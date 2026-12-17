/*
 * Pending-binding queue (phase 2 — QR gate).
 *
 * Some tabs (locations.json `requireQrBinding:true`, e.g. P3 Work Order) must NOT
 * print a label straight away. A completed/entered job on such a tab is STAGED
 * here first; the operator has to physically scan the workcell's Green (Start) and
 * Red (End) engraved QR tags before the label is released to the real print queue.
 * This is a compliance interlock, not an MES integration — the AI cameras detect
 * the physical start/end independently; we only gate our own printing.
 *
 * A tag is a 4-digit number where ONLY the 2nd digit is read as the direction:
 *   2nd digit = 1 -> Start (Green),  2 -> End (Red).
 * The 1st digit (workcell) and last two (sequence) are NOT validated — any 4-digit
 * tag whose 2nd digit is 1 or 2 binds. The full scanned number is still recorded and
 * written to Postgres. Rescanning the same colour replaces it (e.g. change Green from
 * 2101 to 2102). Anything that isn't such a 4-digit tag is rejected (no lockout).
 *
 * Model: one job runs per workcell, so a location has ONE active (front) item;
 * further triggers queue BEHIND it and only become active once the front item is
 * cleared/removed. The staged jobs and their scans survive restart.
 *
 * On full binding the item is handed to the existing print queue (printQueue.add),
 * inheriting all of its resilience — nothing about printing changes here.
 */

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');

const printQueue = require('./printQueue');
const db = require('./db');
const qrLink = require('./qrLink');
const reworkQrLink = require('./reworkQrLink');

const { fileFor, atomicWrite, fail } = require('./localStore');
const FILE = fileFor('binding-jobs.json');

let jobs = [];
let seq = 0;
const releasesInProgress = new Map();

// ---- persistence ----------------------------------------------------------
function persist() {
  try {
    atomicWrite(FILE, { jobs });
  } catch (err) {
    console.error('[binding] could not persist:', err.message);
  }
}

function saveSplit(next) {
  atomicWrite(FILE, { jobs: next });
  jobs = next;
}

function load() {
  try {
    const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (!Array.isArray(saved.jobs)) throw new Error('Invalid saved QR binding queue');
    jobs = saved.jobs;
    seq = jobs.reduce((m, j) => Math.max(m, Number(j.id) || 0), 0);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

// ---- helpers --------------------------------------------------------------
// Decode a 4-digit QR tag by its 2nd digit only -> { dir:'start'|'end', tag:<int> },
// or null if it isn't a 4-digit number whose 2nd digit is 1 or 2. The 1st digit
// (workcell) and last two (sequence) are ignored for gating but kept in `tag`.
function decode(token) {
  const t = String(token || '').trim();
  const m = t.match(/^\d([12])\d{2}$/);
  if (!m) return null;
  return { dir: m[1] === '1' ? 'start' : 'end', tag: Number(t) };
}

// The item the operator is acting on: the one they SELECTED (by id) in the list,
// or the front (oldest) item when no id is given. The queue keeps its order; the
// selection just chooses which staged job the preview/scan/print apply to.
function itemFor(location, id, mode) {
  const forLoc = jobs.filter((j) =>
    !j.dismissed && j.location === location && (!mode || (j.bindingMode || 'normal') === mode)
  );
  if (id != null && id !== '') {
    return forLoc.find((j) => j.id === Number(id)) || null;
  }
  return forLoc[0] || null;
}

// Public snapshot for the UI, per location: the active item is marked so the
// front-end shows its checklist; the rest render as "waiting".
function list(location) {
  const forLoc = jobs.filter((j) => !j.dismissed && (!location || j.location === location));
  const activeId = location && forLoc.length ? forLoc[0].id : null;
  return forLoc.map((j) => {
    const single = j.parts?.length === 1 ? j.parts[0] : null;
    const startTag = single?.startTag ?? j.startTag ?? null;
    const endTag = single?.endTag ?? j.endTag ?? null;
    const editable = j.splitTotal >= 2 && !splitStarted(j);
    return {
      id: j.id,
      paintingJtc: j.paintingJtc,
      sourceJtc: j.sourceJtc || null,
      location: j.location,
      boundStart: single ? !!startTag : !!j.boundStart,
      boundEnd: single ? !!endTag : !!j.boundEnd,
      bindingMode: j.bindingMode || 'normal',
      boundRework: !!j.boundRework,
      reworkQrId: j.reworkQrId || null,
      startTag,
      endTag,
      printed: !!j.printed,
      ...(j.parts ? {
        labelCount: j.parts.length,
        labelCountEditable: editable,
        splitTotal: j.splitTotal ?? null,
        splitNeedsRefresh: splitNeedsRefresh(j),
      } : {}),
      ...(j.parts?.length === 2 ? {
        currentPart: j.parts.find((part) => part.printJobId == null)?.number ?? null,
        splitEditable: editable,
        parts: j.parts.map(({ number, qty, startTag, endTag, printJobId, qrLinkId }) => ({
          number, qty, startTag, endTag, printJobId, qrLinkId, archivedReprint: printQueue.archivedReprintInfo(printJobId),
        })),
      } : {}),
      active: j.id === activeId,
    };
  });
}

async function barcodeIdFor(jtc, knownId) {
  const id = Number(knownId ?? (await db.getOne(jtc))?.barcodeId);
  if (!Number.isSafeInteger(id) || id < 1) throw fail('This JTC has no valid database job ID for QR binding.', 409);
  return id;
}

async function readSavedPart(jtc, part, pairNumber, barcodeId) {
  if (!qrLink.configured() || (part?.printJobId == null && part?.qrLinkId == null)) return null;
  return qrLink.readWorkOrder(await barcodeIdFor(jtc, barcodeId), pairNumber, part.qrLinkId);
}

async function listWithQrTags(location, selectedId) {
  const rows = list(location);
  const selected = rows.find((row) => row.id === Number(selectedId))
    || rows.find((row) => !row.printed && row.parts?.some((part) => part.printJobId != null))
    || rows.find((row) => !row.printed)
    || rows.at(-1);
  const item = selected && itemFor(location, selected.id);
  if (!qrLink.configured() || !item?.parts?.some((part) => part.printJobId != null)) return rows;
  try {
    const barcodeId = await barcodeIdFor(item.paintingJtc, item.qrBarcodeId);
    const saved = await Promise.all(item.parts.map((part) =>
      readSavedPart(item.paintingJtc, part, item.parts.length === 2 ? part.number : null, barcodeId)));
    if (selected.parts) {
      selected.parts = selected.parts.map((part, index) => saved[index]
        ? { ...part, startTag: saved[index].startTag, endTag: saved[index].endTag }
        : part);
    } else if (saved[0]) {
      selected.startTag = saved[0].startTag;
      selected.endTag = saved[0].endTag;
    }
  } catch (err) {
    selected.qrReadError = err.status ? err.message : 'Could not load the saved QR numbers from the database.';
  }
  return rows;
}

async function previewQrTags(location, id, partNumber, barcodeId) {
  const item = itemFor(location, id, 'normal');
  const part = item?.parts?.find((entry) => entry.number === requestedPartNumber(item, partNumber));
  return readSavedPart(item?.paintingJtc, part, partNumber, barcodeId);
}

// ---- operations -----------------------------------------------------------
// Stage a job for binding. Deduped by paintingJtc+location so the auto-trigger and
// a manual scan of the same JTC don't create two rows. Returns the (existing or
// new) item's public shape.
function add(paintingJtc, location, sourceJtc, bindingMode, loc, jobQuantity, { reopenCompleted = false } = {}) {
  const jtc = String(paintingJtc || '').trim();
  const mode = bindingMode === 'rework' ? 'rework' : 'normal';
  const existing = jobs.find((j) =>
    j.location === location &&
    (j.paintingJtc === jtc || (j.parts && sourceJtc && j.sourceJtc === sourceJtc)) &&
    (j.bindingMode || 'normal') === mode &&
    (!j.printed || j.parts)
  );
  if (existing?.dismissed) {
    if (reopenCompleted) {
      replaceJob(existing, { dismissed: false });
      return list(location).find((job) => job.id === existing.id);
    }
    throw Object.assign(fail('The Work Order labels for this Painting job were already queued. Check the print queue.', 409),
      { code: 'WORK_ORDER_ALREADY_QUEUED' });
  }
  const useWorkOrder = mode === 'normal' && loc?.splitPartOneQty != null;
  if (existing && useWorkOrder && (!existing.parts || splitNeedsRefresh(existing))) {
    const total = validateWorkOrderTotal(jobQuantity);
    const first = existing.parts?.[0] || newPart(1, total);
    const parts = total > 1 && existing.parts
      ? withSplitQuantities(existing, defaultSplitPartOne(total, loc.splitPartOneQty), total)
      : [{ ...first, qty: total, startTag: first.startTag ?? existing.startTag, endTag: first.endTag ?? existing.endTag }];
    replaceJob(existing, { splitTotal: total, parts, startTag: null, endTag: null });
  }
  if (existing) return list(location).find((x) => x.id === existing.id);
  const splitTotal = useWorkOrder ? validateWorkOrderTotal(jobQuantity) : null;
  const job = {
    id: ++seq,
    paintingJtc: jtc,
    sourceJtc: sourceJtc ? String(sourceJtc).trim() : null,
    location: location || null,
    bindingMode: mode,
    boundStart: false,
    boundEnd: false,
    startTag: null,
    endTag: null,
    printed: false,
    at: Date.now(),
  };
  if (useWorkOrder) {
    job.splitTotal = splitTotal;
    const partOne = splitTotal >= 2 ? defaultSplitPartOne(splitTotal, loc.splitPartOneQty) : splitTotal;
    job.parts = [newPart(1, partOne)];
    if (partOne < splitTotal) job.parts.push(newPart(2, splitTotal - partOne));
    saveSplit([...jobs, job]);
  } else {
    jobs.push(job);
    persist();
  }
  return list(location).find((x) => x.id === job.id);
}

function splitStarted(job) {
  return job.parts?.some((part) => part.printJobId != null || part.qrLinkId != null || releasesInProgress.has(part.releaseKey)
    || printQueue.findSplitPrint(part.releaseKey) != null);
}

function splitNeedsRefresh(job) {
  return !!job.parts && job.splitTotal == null && !splitStarted(job);
}

const refreshSplitMessage = 'Rescan this JTC to load its job quantity before printing.';

function validateWorkOrderTotal(jobQuantity) {
  const total = Number(jobQuantity);
  if (!Number.isSafeInteger(total) || total < 1) {
    throw fail('A Work Order label requires a positive whole-piece job quantity.', 422);
  }
  return total;
}

function defaultSplitPartOne(total, partOnePer50) {
  return Math.max(1, Math.min(total - 1, Math.floor(total * partOnePer50 / 50)));
}

function withSplitQuantities(job, partOne, total = job.splitTotal) {
  return job.parts.map((part) => ({ ...part, qty: part.number === 1 ? partOne : total - partOne }));
}

function newPart(number, qty) {
  return { number, qty, startTag: null, endTag: null, printJobId: null, releaseKey: randomUUID() };
}

function replaceJob(item, changes) {
  saveSplit(jobs.map((job) => job === item ? { ...job, ...changes } : job));
}

function updateLabelCount(loc, id, labelCount, previousLabelCount) {
  if (!Number.isInteger(id) || ![1, 2].includes(labelCount)) throw fail('Select a Work Order and choose one or two labels.');
  const item = itemFor(loc.id, id, 'normal');
  if (!item?.parts || loc.splitPartOneQty == null) throw fail('This Work Order is no longer available.', 404);
  if (splitStarted(item)) throw fail('The label count is locked because a label has already been queued.', 409);
  if (splitNeedsRefresh(item)) throw fail(refreshSplitMessage, 409);
  if (item.parts.length === labelCount) return;
  if (item.parts.length !== previousLabelCount) throw fail('The label count changed. Check the current choice and try again.', 409);
  const total = item.splitTotal;
  const [first] = item.parts;
  if (labelCount === 1) {
    replaceJob(item, { parts: [{ ...first, qty: total }], savedSplitQty: first.qty });
  } else {
    if (total < 2) throw fail('Two labels require a job quantity of at least 2 pieces.');
    const qty = item.savedSplitQty ?? defaultSplitPartOne(total, loc.splitPartOneQty);
    replaceJob(item, { parts: [{ ...first, qty }, newPart(2, total - qty)] });
  }
}

function updateSplit(location, id, partOneQty, previousQty) {
  if (!Number.isInteger(id)) throw fail('Select a split Work Order first.');
  const item = itemFor(location, id, 'normal');
  if (item?.parts?.length !== 2) throw fail('This split Work Order is no longer available.', 404);
  if (splitStarted(item)) throw fail('The split is locked once either label is confirmed.', 409);
  if (splitNeedsRefresh(item)) throw fail(refreshSplitMessage, 409);
  const max = item.splitTotal - 1;
  if (!Number.isSafeInteger(partOneQty) || partOneQty < 1 || partOneQty > max) {
    throw fail(`Part 1 quantity must be a whole number from 1 to ${max}.`);
  }
  if (partOneQty === item.parts[0].qty) return;
  if (previousQty !== item.parts[0].qty) throw fail('The split was changed. Cancel your edit to load the latest quantities.', 409);
  replaceJob(item, { parts: withSplitQuantities(item, partOneQty) });
}

function requestedPartNumber(item, partNumber) {
  return item.parts.length === 1 ? (partNumber == null ? 1 : null) : partNumber;
}

function workOrderReleaseInProgress(item) {
  return item.parts.some((part) => releasesInProgress.has(part.releaseKey));
}

// Validate a scanned token against the ACTIVE item's workcell tags and record the
// Start/End bind. Returns { ok, role?, error?, item? }. Never throws on a bad scan
// — a mismatch is a normal, retryable outcome (no lockout).
async function scan(location, token, id, bindingMode = 'normal', partNumber) {
  const mode = bindingMode === 'rework' ? 'rework' : 'normal';
  const item = itemFor(location, id, mode);
  if (!item) return { ok: false, error: 'No job is waiting for QR binding on this station.' };
  if (item.printed) return { ok: false, error: 'This label has already been queued. Select a new job or use Reprint.' };
  if (releasesInProgress.has(item.id)) return { ok: false, error: 'This label is being queued. Check the print queue.' };
  const snap = () => list(location).find((x) => x.id === item.id);
  if (mode === 'rework') {
    const t = String(token || '').trim();
    if (!/^03\d{2}$/.test(t)) {
      return { ok: false, error: 'Unrecognised Rework QR — expected a 03xx Black QR tag.', item: snap() };
    }
    item.reworkQrId = t;
    item.boundRework = true;
    persist();
    return { ok: true, role: 'rework', tag: t, item: snap() };
  }
  const d = decode(token);
  if (!d) {
    return { ok: false, error: 'Unrecognised QR tag — expected a 4-digit tag (2nd digit 1 = Start, 2 = End).', item: snap() };
  }
  if (item.parts) {
    if (splitNeedsRefresh(item)) return { ok: false, error: refreshSplitMessage, item: snap() };
    const number = requestedPartNumber(item, partNumber);
    const part = item.parts.find((p) => p.number === number);
    if (!part) return { ok: false, error: 'Select a QR pair before scanning.' };
    if (part.printJobId != null) return { ok: false, error: 'This pair has already been queued. Select the other pair to scan.' };
    if (workOrderReleaseInProgress(item)) return { ok: false, error: 'Wait for the confirmed label to enter the print queue.' };
    const field = d.dir === 'start' ? 'startTag' : 'endTag';
    const other = item.parts.find((p) => p !== part);
    let savedOther;
    if (other?.printJobId != null || other?.qrLinkId != null) {
      try { savedOther = await readSavedPart(item.paintingJtc, other, other.number, item.qrBarcodeId); }
      catch (err) { return { ok: false, error: err.status ? err.message : 'Could not check the other QR pair. Try again.' }; }
    }
    const current = itemFor(location, item.id, mode);
    const currentPart = current?.parts?.find((entry) => entry.releaseKey === part.releaseKey);
    if (!currentPart || currentPart.number !== requestedPartNumber(current, partNumber) || currentPart.printJobId != null) {
      return { ok: false, error: 'The selected QR pair changed. Check the screen and scan again.' };
    }
    if (workOrderReleaseInProgress(current)) return { ok: false, error: 'Wait for the confirmed label to enter the print queue.' };
    if (currentPart.qrLinkId != null || printQueue.findSplitPrint(currentPart.releaseKey) != null) {
      return { ok: false, error: 'This pair has already been confirmed. Select Confirm print again to finish queuing it.' };
    }
    const duplicate = other && qrLink.duplicateQr([savedOther || other], part.number, { [field]: d.tag });
    if (duplicate) return { ok: false, error: duplicate.error, item: snap() };
    const next = { ...currentPart, [field]: d.tag };
    replaceJob(current, { parts: current.parts.map((p) => p === currentPart ? next : p) });
    return { ok: true, role: d.dir, tag: d.tag, item: snap() };
  }
  // Only the direction (2nd digit) gates. Rescanning the same colour replaces its tag.
  if (d.dir === 'start') { item.startTag = d.tag; item.boundStart = true; }
  else { item.endTag = d.tag; item.boundEnd = true; }
  persist();
  return { ok: true, role: d.dir, tag: d.tag, item: snap() };
}

const changedQrMessage = 'The QR binding changed. Review the updated QRs before confirming print.';
function normalTagsChanged(binding, expected) {
  return expected && (binding.startTag !== expected.startTag || binding.endTag !== expected.endTag);
}

async function runRelease(key, release) {
  if (releasesInProgress.has(key)) return releasesInProgress.get(key);
  const pending = Promise.resolve().then(release);
  releasesInProgress.set(key, pending);
  try { return await pending; }
  finally { releasesInProgress.delete(key); }
}

// Place the confirmed binding in the print queue and preserve it for preview.
async function releasePrint(location, id, bindingMode = 'normal', partNumber, expected) {
  const mode = bindingMode === 'rework' ? 'rework' : 'normal';
  const item = itemFor(location, id, mode);
  if (!item) return { ok: false, error: 'No job is waiting for QR binding on this station.' };
  if (item.parts) {
    if (splitNeedsRefresh(item)) return { ok: false, error: refreshSplitMessage };
    const part = item.parts.find((p) => p.number === requestedPartNumber(item, partNumber));
    if (!part) return { ok: false, error: 'Select a QR pair before confirming its label.' };
    if (part.printJobId != null) return { ok: true, queued: true, id: part.printJobId, partNumber };
    if (!part.startTag || !part.endTag) {
      return { ok: false, error: 'Scan both QR tags for the selected pair before printing.' };
    }
    if (normalTagsChanged(part, expected)) return { ok: false, error: changedQrMessage };
    if (!releasesInProgress.has(part.releaseKey) && workOrderReleaseInProgress(item)) {
      return { ok: false, error: 'Wait for the other label to enter the print queue, then confirm this pair.' };
    }
    return runRelease(part.releaseKey, () => releaseWorkOrder(item, part, partNumber));
  }
  if (mode === 'rework') {
    if (!item.boundRework) {
      return { ok: false, error: 'Scan the Black Rework QR before printing.' };
    }
    if (expected && item.reworkQrId !== expected.reworkQrId) return { ok: false, error: changedQrMessage };
    return runRelease(item.id, () => releaseRework(item));
  }
  if (!item.boundStart || !item.boundEnd) {
    return { ok: false, error: 'Scan the Green (Start) and Red (End) QR tags before printing.' };
  }
  if (normalTagsChanged(item, expected)) return { ok: false, error: changedQrMessage };
  const firstRelease = !item.printed;
  const r = printQueue.add(item.paintingJtc, item.location, item.sourceJtc, {
    qrTags: { startTag: item.startTag, endTag: item.endTag },
  });
  item.printed = true;
  persist();
  // Log the QR<->JTC bind to Postgres on the FIRST release only (a reprint doesn't
  // duplicate the row). Best-effort: never let an audit-DB hiccup block the print.
  if (firstRelease) {
    logBinding(item.paintingJtc, item.startTag, item.endTag)
      .catch((e) => console.error('[binding] qrLink error:', e.message));
  }
  return { ok: true, queued: true, id: r.id, position: r.position, paused: r.paused };
}

async function releaseRework(item) {
  if (!item.printed) {
    let rec;
    try {
      rec = await db.getOne(item.paintingJtc);
    } catch (err) {
      return {
        ok: false,
        error: `Could not resolve Painting JTC ${item.paintingJtc} from SQL Server: ${err.message}`,
      };
    }
    const jtcId = rec && rec.barcodeId != null ? Number(rec.barcodeId) : null;
    if (!Number.isInteger(jtcId)) {
      return { ok: false, error: `Painting JTC ${item.paintingJtc} has no valid SQL Server Job.Id.` };
    }
    const linked = await reworkQrLink.record({ qrId: item.reworkQrId, jtcId, remarks: null });
    if (!linked.ok) return { ok: false, error: linked.error, alreadyBound: linked.reason === 'already-bound' };
  }
  const result = printQueue.add(item.paintingJtc, item.location, item.sourceJtc);
  item.printed = true;
  persist();
  return { ok: true, queued: true, ...result };
}

async function releaseWorkOrder(item, part, partNumber) {
  const { number, qty, releaseKey, startTag, endTag } = part;
  const queuedId = printQueue.findSplitPrint(releaseKey);
  if (queuedId != null) {
    markWorkOrderQueued(item, part, queuedId);
    return { ok: true, queued: true, id: queuedId, partNumber };
  }
  const qrTags = { startTag, endTag };
  const barcodeId = qrLink.configured() ? await barcodeIdFor(item.paintingJtc, item.qrBarcodeId) : null;
  const other = item.parts.find((entry) => entry !== part);
  if (other) {
    const savedOther = await readSavedPart(item.paintingJtc, other, other.number, barcodeId);
    const duplicate = qrLink.duplicateQr([savedOther || other], number, qrTags);
    if (duplicate) return rejectWorkOrderQr(item, part, duplicate);
  }
  let qrLinkId = part.qrLinkId;
  if (barcodeId && !qrLinkId) {
    const saved = await qrLink.saveWorkOrder(barcodeId, partNumber, qrTags);
    if (saved.duplicate) return rejectWorkOrderQr(item, part, saved.duplicate);
    qrLinkId = saved.id;
    const linkedPart = { ...part, qrLinkId };
    replaceJob(item, { qrBarcodeId: barcodeId, parts: item.parts.map((p) => p === part ? linkedPart : p) });
    item = itemFor(item.location, item.id, 'normal');
    part = linkedPart;
  }
  const result = printQueue.add(item.paintingJtc, item.location, item.sourceJtc, {
    splitPart: partNumber == null ? undefined : { number, qty },
    workOrderQty: partNumber == null ? qty : undefined,
    releaseKey,
    qrTags,
    qrLinkId,
    qrBarcodeId: barcodeId,
  });
  markWorkOrderQueued(item, part, result.id);
  return { ok: true, queued: true, ...result, partNumber };
}

function markWorkOrderQueued(item, part, id) {
  const parts = item.parts.map((entry) => entry === part ? { ...entry, printJobId: id } : entry);
  replaceJob(item, { parts, printed: parts.every((entry) => entry.printJobId != null) });
}

function rejectWorkOrderQr(item, part, { field, error }) {
  replaceJob(item, { parts: item.parts.map((entry) => entry === part ? { ...entry, [field]: null } : entry) });
  return { ok: false, error };
}

// Resolve the printed painting JTC's Job.Id and write the QR bind row, using the
// actual scanned tags (e.g. 2101 / 2201) exactly as they came in.
async function logBinding(paintingJtc, qrStart, qrEnd, pairNumber) {
  let barcodeId = null;
  try {
    const rec = await db.getOne(paintingJtc);
    barcodeId = rec && rec.barcodeId != null ? Number(rec.barcodeId) : null;
  } catch (e) {
    console.error('[binding] could not resolve Job.Id for', paintingJtc, '-', e.message);
  }
  if (barcodeId == null) {
    console.warn('[binding] no Job.Id for', paintingJtc, '- skipping qrLink write');
    return;
  }
  const res = await qrLink.record({ jtcBarcodeId: barcodeId, qrStart, qrEnd, pairNumber });
  if (res.ok) console.log(`[binding] logged qr_jtc_link #${res.id}: barcode=${barcodeId} start=${qrStart} end=${qrEnd}${pairNumber == null ? '' : ' pair=' + pairNumber}`);
}

function remove(id, location) {
  const item = itemFor(location, id);
  if (id != null && id !== '' && item) removeItems((j) => j === item);
}

// Clear all staged bindings for a location (the operator's "Clear").
function clear(location) {
  removeItems((j) => !location || j.location === location);
}

function removeItems(matches) {
  if (jobs.some((j) => matches(j) && releasesInProgress.has(j.id))) {
    throw fail('Wait for the confirmed label to enter the print queue.', 409);
  }
  if (jobs.some((j) => matches(j) && !j.printed && splitStarted(j))) {
    throw fail('Finish both QR pairs before clearing this job.', 409);
  }
  // Keep a completed split's identity so rescanning it cannot create more labels.
  saveSplit(jobs.flatMap((j) => {
    if (!matches(j)) return [j];
    return j.parts && j.printed ? [{ ...j, dismissed: true }] : [];
  }));
}

load();

module.exports = { add, list, listWithQrTags, previewQrTags, updateLabelCount, updateSplit, scan, releasePrint, remove, clear };
