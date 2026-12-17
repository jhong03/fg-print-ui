'use strict';

// ---- Elements -------------------------------------------------------------
const input = document.getElementById('jtcInput');
const jtcPicker = document.getElementById('jtcPicker');
const jtcKeypad = document.getElementById('jtcKeypad');
const suggestions = document.getElementById('suggestions');
const statusEl = document.getElementById('status');
const emptyState = document.getElementById('emptyState');
const label = document.getElementById('label');
const actions = document.getElementById('actions');
const printBtn = document.getElementById('printBtn');
const previewBtn = document.getElementById('previewBtn');
const clearBtn = document.getElementById('clearBtn');
const labelMount = document.getElementById('labelMount');
const previewNote = document.getElementById('previewNote');
const tsplPanel = document.getElementById('tsplPanel');
const tsplView = document.getElementById('tsplView');
const tsplCopy = document.getElementById('tsplCopy');
const reloadTplBtn = document.getElementById('reloadTplBtn');
const tabs = document.getElementById('tabs');
const masterTabs = document.getElementById('masterTabs');
const modeToggle = document.getElementById('modeToggle');
const operatorGuide = document.getElementById('operatorGuide');
const operatorSteps = document.getElementById('operatorSteps');
const operatorInstruction = document.getElementById('operatorInstruction');
const previewSize = document.getElementById('previewSize');
const scrollCountdown = document.getElementById('scrollCountdown');
const showOperatorPreview = document.getElementById('showOperatorPreview');

let activeIndex = -1;   // highlighted suggestion for keyboard nav
let currentList = [];   // current suggestion data
let suggestionRequest = 0;
let debounceTimer = null;

// ---- Setup ----------------------------------------------------------------
input.disabled = true;
initLocations();

// ---- Destination tabs -----------------------------------------------------
/*
 * Each tab is a print destination (printer + label template + calibration) from
 * /api/locations. The same list ships to every terminal; the operator picks the
 * one for their station and it's remembered here so it survives a reload.
 */
const LOC_KEY = 'jtc.locationId';
let currentLocation = null;   // { id, name, group, templateId, variant } or null
let locationName = {};        // id -> friendly name, for labelling queued jobs
let allLocations = [];        // every destination from /api/locations
let currentGroup = null;      // the selected master tab (group)
let locationEpoch = 0;       // invalidates UI replies from a previously selected mode/tab

function bindingModeFor(loc = currentLocation) {
  if (loc?.reworkQrBinding || loc?.bindingMode === 'rework') return 'rework';
  if (loc?.requireQrBinding || loc?.bindingMode === 'normal') return 'normal';
  return null;
}

function hasBindingGate(loc = currentLocation) {
  return !!bindingModeFor(loc);
}

function bindingInstructions(loc = currentLocation) {
  const mode = bindingModeFor(loc);
  if (mode === 'rework') return 'Scan the Black Rework QR (03xx), then confirm print.';
  if (loc?.splitPartOneQty != null) return 'Choose the number of WO labels, then scan one Green Start and Red End pair for each label.';
  if (mode === 'normal') return 'Scan the Green Start and Red End QR tags, then confirm print.';
  return '';
}

function bindingStatus(loc = currentLocation, staged = false) {
  const text = bindingInstructions(loc);
  return staged && text ? 'Staged — ' + text[0].toLowerCase() + text.slice(1) : text;
}

function sameLocation(loc, epoch) {
  return currentLocation?.id === loc?.id && locationEpoch === epoch;
}

// Group helpers. A location with no `group` falls into "Other".
const groupOf = (loc) => (loc && loc.group) || 'Other';
const modeGroupOf = (loc) => (loc && loc.modeGroup) || (loc && loc.id) || '';
const modeMembers = (loc) => allLocations.filter((x) => modeGroupOf(x) === modeGroupOf(loc));
function groupList() {
  const seen = [];
  allLocations.forEach((l) => { const g = groupOf(l); if (!seen.includes(g)) seen.push(g); });
  return seen;
}
const locsInGroup = (g) => allLocations.filter((l) => groupOf(l) === g);

// The location query string appended to GETs (empty until tabs load; the server
// then falls back to the first tab, so a print is never mis-routed silently).
function locQuery() {
  return currentLocation ? '&location=' + encodeURIComponent(currentLocation.id) : '';
}

async function initLocations() {
  let list;
  try {
    const res = await fetch('/api/locations');
    if (!res.ok) throw new Error('locations ' + res.status);
    list = await res.json();
  } catch (_) {
    setStatus('Could not load label groups. Refresh the page to try again.', true);
    return;
  }
  if (!Array.isArray(list) || !list.length) return;

  allLocations = list.filter((loc) => loc.visible !== false);
  // id -> name, so the queue can label each job with its destination.
  locationName = Object.fromEntries(list.map((l) => [l.id, l.name]));
  if (!allLocations.length) {
    currentLocation = null;
    currentGroup = null;
    masterTabs.hidden = tabs.hidden = modeToggle.hidden = true;
    emptyState.querySelector('p').textContent = 'No labels are visible. Open Printer settings to show a group and its labels.';
    setStatus('All labels are hidden on this screen.');
    return;
  }

  const savedId = localStorage.getItem(LOC_KEY);
  currentLocation = allLocations.find((l) => l.id === savedId) || allLocations[0];
  localStorage.setItem(LOC_KEY, currentLocation.id);
  currentGroup = groupOf(currentLocation);
  renderMasterTabs();
  renderSubTabs();
  input.disabled = false;
  input.focus();
  setStatus(bindingStatus());
  refreshBinding();
}

// Master tabs = the distinct groups (e.g. P1 / P3). Hidden when there's only one
// group (no point categorising a single bucket).
function renderMasterTabs() {
  const groups = groupList();
  if (groups.length <= 1) { masterTabs.hidden = true; masterTabs.innerHTML = ''; return; }
  masterTabs.innerHTML = '';
  groups.forEach((g) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tab tab--master';
    btn.setAttribute('role', 'tab');
    btn.dataset.group = g;
    btn.textContent = g;
    btn.addEventListener('click', () => selectGroup(g));
    masterTabs.appendChild(btn);
  });
  masterTabs.hidden = false;
  markMasterTabs();
}

// Sub tabs = the destinations inside the current group. Hidden when the group has a
// single destination (the master tab already IS that destination).
function renderSubTabs() {
  const locs = locsInGroup(currentGroup);
  const pages = [];
  locs.forEach((loc) => {
    if (!pages.some((x) => modeGroupOf(x) === modeGroupOf(loc))) pages.push(loc);
  });
  // Hide the row only when there are NO tabs. A single tab still shows (the operator
  // wants to see which label type this terminal is on, even if it's the only one).
  if (pages.length < 1) { tabs.hidden = true; tabs.innerHTML = ''; renderModeToggle(); return; }
  tabs.innerHTML = '';
  pages.forEach((loc) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tab';
    btn.setAttribute('role', 'tab');
    btn.dataset.modeGroup = modeGroupOf(loc);
    btn.textContent = loc.name.replace(/\s+Rework$/i, '');
    btn.addEventListener('click', () => selectLocation(loc));
    tabs.appendChild(btn);
  });
  tabs.hidden = false;
  renderModeToggle();
  markActiveTab();
}

function renderModeToggle() {
  if (!modeToggle) return;
  const members = modeMembers(currentLocation)
    .filter((loc) => loc.mode === 'normal' || loc.mode === 'rework');
  if (members.length < 2) {
    modeToggle.hidden = true;
    modeToggle.innerHTML = '';
    return;
  }
  modeToggle.innerHTML = '';
  members.forEach((loc) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mode-toggle__btn' + (loc.id === currentLocation?.id ? ' mode-toggle__btn--active' : '');
    btn.textContent = loc.mode === 'rework' ? 'Rework' : 'Normal';
    btn.setAttribute('aria-pressed', loc.id === currentLocation?.id ? 'true' : 'false');
    btn.addEventListener('click', () => selectLocation(loc));
    modeToggle.appendChild(btn);
  });
  modeToggle.hidden = false;
}

function markMasterTabs() {
  masterTabs.querySelectorAll('.tab').forEach((b) => {
    const on = b.dataset.group === currentGroup;
    b.classList.toggle('tab--active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
}

function markActiveTab() {
  const group = currentLocation ? modeGroupOf(currentLocation) : null;
  tabs.querySelectorAll('.tab').forEach((b) => {
    const on = b.dataset.modeGroup === group;
    b.classList.toggle('tab--active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
}

// Pick a master group: switch to its destinations and select one (keep the current
// destination if it's in this group, else its first).
function selectGroup(g) {
  if (g === currentGroup) return;
  currentGroup = g;
  markMasterTabs();
  renderSubTabs();
  const locs = locsInGroup(g);
  const target = locs.find((l) => l.id === currentLocation?.id) || locs[0];
  if (target) selectLocation(target);
}

function selectLocation(loc) {
  if (currentLocation && loc.id === currentLocation.id) { markActiveTab(); return; }
  const resetPreview = hasBindingGate() || hasBindingGate(loc);
  currentLocation = loc;
  locationEpoch++;
  hideSuggestions();
  manualJobQueued = false;
  clearTimeout(stageScrollTimer);
  setPreviewExpanded(false);
  if (resetPreview) { showEmpty(); hideTspl(); }
  localStorage.setItem(LOC_KEY, loc.id);
  // Keep the master tab + sub bar in sync if this selection changed the group.
  if (groupOf(loc) !== currentGroup) {
    currentGroup = groupOf(loc);
    markMasterTabs();
    renderSubTabs();
  }
  markActiveTab();
  renderModeToggle();
  setStatus(bindingStatus(loc));
  hideBindingError();
  bindingReprintStatus.hidden = true;
  selectedBinding = null;
  selectedPair = null;
  showCompletedBindings = false;
  bindingPreview = null;
  renderedBindingKey = '';
  // The template + variant just changed, so anything on screen is now stale.
  if (currentJtc) {
    renderLabelPreview(currentJtc, labelMount, currentLocation);
    if (!tsplPanel.hidden) refreshTspl();
  }
  // Reset binding selection so the new tab shows its own staged work (front item).
  selectedBindingId = null;
  bindingCleared = false;
  lastMaxBindingId = 0;
  renderBinding([]); // Remove the previous mode's rows and instructions while loading this one.
  refreshBinding();        // pick up the new tab's staged work (if any)
  input.focus({ preventScroll: true });
}

// ---- Scan detection -------------------------------------------------------
/*
 * A scanned code arrives as a whole value, not one character at a time — either
 * as a paste (Ctrl+V, or a scanner in clipboard mode) or as a burst of
 * keystrokes far faster than anyone can type. Either way we accept it straight
 * away instead of waiting for Enter. Hand-typing still gets the suggestion list.
 */
const SCAN_GAP_MS = 40;    // max ms between keystrokes to still count as a burst
const SCAN_MIN_LEN = 4;    // a burst must be this long before it counts as a scan
const isJtcBarcode = (value) => /^\*j\d+$/i.test(value);
const SCAN_SETTLE_MS = 60; // wait this long for more characters before accepting
let pasted = false;
let burstLen = 0;
let lastCharAt = 0;
let suppressTapDropdown = false;   // skip the tap-dropdown during a programmatic focus()

input.addEventListener('paste', () => { pasted = true; });

// Touchscreen support: the workcells have NO keyboard, so tapping the JTC field
// opens the dropdown to pick from — recent JTCs for this tab's model when empty, or
// matches for the current text. Bound to CLICK/TAP ONLY (not focus): a scan's
// programmatic focus() must never pop the list — only a deliberate tap does.
function openSuggestionsOnTap() {
  if (suppressTapDropdown) return;   // guard: a programmatic focus/select, not a tap
  const q = input.value.trim();
  input.select();               // select any existing text so a scan/tap replaces it
  clearTimeout(debounceTimer);
  showSuggestionMessage('Searching…');
  runSearch(q);
}
input.addEventListener('click', openSuggestionsOnTap);

jtcKeypad.addEventListener('mousedown', (event) => {
  if (event.target.closest('[data-jtc-key]')) event.preventDefault();
});
jtcKeypad.addEventListener('click', (event) => {
  const key = event.target.closest('[data-jtc-key]')?.dataset.jtcKey;
  if (key == null) return;
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  if (key === 'clear') input.value = '';
  else if (key === 'backspace') input.setRangeText('', start === end ? Math.max(0, start - 1) : start, end, 'end');
  else input.setRangeText(key, start, end, 'end');

  // Keypad entry filters suggestions without passing through scan detection.
  clearTimeout(debounceTimer);
  showSuggestionMessage('Searching…');
  const query = input.value.trim();
  debounceTimer = setTimeout(() => { if (!jtcPicker.hidden) runSearch(query); }, 130);
});
jtcKeypad.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  hideSuggestions();
  input.focus({ preventScroll: true });
  scheduleStageScroll(true);
});

// ---- Search / suggestions -------------------------------------------------
input.addEventListener('input', (e) => {
  const q = input.value.trim();
  const now = performance.now();
  const gap = now - lastCharAt;
  lastCharAt = now;
  burstLen = gap < SCAN_GAP_MS ? burstLen + 1 : 1;

  clearTimeout(debounceTimer);
  hideSuggestions();
  if (!q) { pasted = false; burstLen = 0; return; }

  const isScan = pasted || e.inputType === 'insertFromPaste' || burstLen >= SCAN_MIN_LEN
    || (burstLen >= 3 && isJtcBarcode(q));
  pasted = false;
  debounceTimer = isScan
    ? setTimeout(() => acceptScan(q), SCAN_SETTLE_MS)
    : setTimeout(() => runSearch(q), 180);
});

/*
 * Auto-accept a scanned/pasted value. `no=` resolves either a JTC No or a
 * barcode id, so both forms load directly. If the DB doesn't know it, fall back
 * to the suggestion list rather than showing a "not found" dead end.
 */
async function acceptScan(q) {
  if (!currentLocation) return;
  const loc = currentLocation, epoch = locationEpoch;
  // A scanned QR TAG (bare 4-digit WDSS) is a binding scan, not a JTC lookup —
  // route it to the QR gate, clear the box, and blur so the dropdown doesn't cover
  // the preview (the next scan is caught by global capture, which needs no focus).
  if (isQrToken(q)) { bindingScan(q); input.value = ''; settleAfterScan(); return; }
  if (input.value.trim() !== q) return;   // superseded while we waited
  hideSuggestions();
  setStatus('Loading ' + q + '…');
  let record;
  try {
    record = await loadJtc(q);
  } catch (err) {
    if (sameLocation(loc, epoch)) setStatus(err.message, true);
    return;
  }
  if (!sameLocation(loc, epoch)) return;
  if (input.value.trim() !== q) return;   // operator typed/scanned again
  if (!record) { setStatus(''); runSearch(q); return; }
  // Show the resolved JTC No — a scanned barcode id isn't the order number.
  input.value = record.jtcNo || q;
  // On a QR-gated tab the preview is driven by the binding list (selected item),
  // so DON'T renderLabel here — just stage it (avoids a second, conflicting draw).
  if (!hasBindingGate()) renderLabel(record);
  // A scan queues the print hands-free — no button press. (Manual lookups still
  // wait for the Print Label button.) On a QR tab this stages for binding instead.
  enqueuePrint(q, { fromScan: true });
  settleAfterScan();   // blur + hide dropdown so the preview stays clear
}

// After a scan/selection resolves, CLEAR the field, drop the dropdown, and release
// focus. Clearing is essential: the current JTC lives in the preview + binding list,
// NOT the box — leaving its text there means the next scan (e.g. a QR rebind 2102)
// APPENDS to it ("…WF2102") and reads as a bad JTC. Empty + blurred means every
// following scan is fresh: a JTC loads, a 4-digit QR rebinds. Tap the field to bring
// the pick-list back for a manual choice.
function settleAfterScan() {
  input.value = '';
  hideSuggestions();
  input.blur();
  scheduleStageScroll();
}

// ---- Global scan capture (touchscreen kiosks: no keyboard) -----------------
/*
 * Operators may tap a button/panel and lose focus on the JTC field, so a scan would
 * otherwise land nowhere. This routes ANY scan to the right place regardless of what's
 * focused within the app — but only when the field ISN'T already focused (that path
 * owns its input, including the device's on-screen keyboard). Only fast bursts
 * accumulate (a >300ms gap resets the buffer), so slow on-screen typing elsewhere is
 * ignored. Completion = an Enter terminator OR a burst-then-pause, so either scanner
 * mode works. Scan chars are swallowed (preventDefault) so they can't stray-trigger a
 * focused control — JTCs contain spaces, and Space/Enter would "click" a button. This
 * listener lives on OUR document, so it's inert once focus leaves the app / it closes.
 * Nothing here touches the server-side job-end auto-print trigger.
 */
let scanBuf = '';
let scanLastAt = 0;
let scanBufTimer = null;
const SCAN_RESET_MS = 300;    // a gap bigger than this starts a fresh buffer
const GLOBAL_SETTLE_MS = 120; // no-Enter scanners: accept after this quiet gap

document.addEventListener('keydown', (e) => {
  if (document.activeElement === input) return;   // the field owns its own input
  if (e.target.closest?.('#splitForm')) return;
  if (e.ctrlKey || e.altKey || e.metaKey) return;

  const now = performance.now();
  const gap = now - scanLastAt;
  scanLastAt = now;

  if (e.key === 'Enter' || e.key === 'Tab') {     // scanner terminators (either kind)
    if (scanBuf.length >= SCAN_MIN_LEN || isJtcBarcode(scanBuf)) { e.preventDefault(); const v = scanBuf; scanBuf = ''; routeGlobalScan(v); }
    else scanBuf = '';                            // empty buffer -> let Enter/Tab act normally
    return;
  }
  if (e.key.length !== 1) return;                 // Shift, arrows, F-keys, etc.

  if (gap > SCAN_RESET_MS) scanBuf = '';          // too slow to be the same scan
  scanBuf += e.key;
  // Once it's clearly a fast burst, swallow keys so the scan can't drive buttons.
  if (gap < SCAN_GAP_MS && scanBuf.length >= 2) e.preventDefault();

  clearTimeout(scanBufTimer);
  scanBufTimer = setTimeout(() => {
    const v = scanBuf; scanBuf = '';
    if (v.length >= SCAN_MIN_LEN || isJtcBarcode(v)) routeGlobalScan(v);
  }, GLOBAL_SETTLE_MS);
});

// A globally-captured scan: a QR tag drives the current tab's binding; a JTC fills the
// field + loads/queues it — exactly like scanning into the field.
function routeGlobalScan(v) {
  if (!currentLocation) return;
  const val = v.trim();
  if (!val) return;
  if (isQrToken(val)) { bindingScan(val); return; }
  suppressTapDropdown = true;                 // don't pop the dropdown from focus() below
  input.focus({ preventScroll: true });
  input.value = val;
  acceptScan(val).finally(() => { suppressTapDropdown = false; });
}

async function runSearch(q, before = '') {
  const loc = currentLocation, epoch = locationEpoch;
  const request = ++suggestionRequest;
  const isCurrent = () => request === suggestionRequest && sameLocation(loc, epoch) && input.value.trim() === q;
  try {
    const cursor = before ? '&before=' + encodeURIComponent(before) : '';
    const res = await fetch('/api/jtc/search?q=' + encodeURIComponent(q) + locQuery() + cursor);
    if (!res.ok) throw new Error('search failed');
    const rows = await res.json();
    if (!isCurrent() || (!q && jtcPicker.hidden && document.activeElement !== input)) return;
    renderSuggestions(rows, q, res.headers.get('X-JTC-Next-Cursor'), !!before);
  } catch (e) {
    if (isCurrent() && !before && !jtcPicker.hidden) showSuggestionMessage('Could not load jobs. Tap the JTC field to retry.');
  }
}

function renderSuggestions(rows, query, nextCursor, append) {
  if (append) {
    suggestions.querySelector('.s-more')?.remove();
  } else {
    currentList = [];
    activeIndex = -1;
    suggestions.replaceChildren();
    suggestions.scrollTop = 0;
  }
  const firstNewIndex = currentList.length;
  currentList.push(...rows);

  if (!currentList.length) {
    showSuggestionMessage('No matching JTC');
    return;
  }

  rows.forEach((row, i) => {
    const li = document.createElement('li');
    li.setAttribute('role', 'option');
    li.dataset.index = firstNewIndex + i;
    li.innerHTML =
      '<span class="s-jtc"></span><span class="s-part"></span>';
    li.querySelector('.s-jtc').textContent = row.jtcNo;
    li.querySelector('.s-part').textContent = row.partName || '';
    li.addEventListener('mousedown', (ev) => {
      ev.preventDefault();          // keep focus in the input
      selectJtc(row.jtcNo);
    });
    suggestions.appendChild(li);
  });
  if (nextCursor) {
    const more = document.createElement('li');
    more.className = 's-more';
    more.setAttribute('role', 'option');
    more.dataset.nextCursor = nextCursor;
    more.textContent = 'Load more jobs';
    more.addEventListener('mousedown', (event) => event.preventDefault());
    more.addEventListener('click', () => void runSearch(query, nextCursor));
    suggestions.appendChild(more);
  }
  jtcPicker.hidden = false;
  if (append && activeIndex >= firstNewIndex) {
    const options = Array.from(suggestions.querySelectorAll('[role="option"]'));
    activeIndex = Math.min(activeIndex, options.length - 1);
    highlight(options);
  }
}

function resetSuggestions() {
  suggestionRequest++;
  suggestions.replaceChildren();
  currentList = [];
  activeIndex = -1;
}

function showSuggestionMessage(message) {
  resetSuggestions();
  const row = document.createElement('li');
  row.className = 's-empty';
  row.textContent = message;
  suggestions.appendChild(row);
  jtcPicker.hidden = false;
}

function hideSuggestions() {
  jtcPicker.hidden = true;
  resetSuggestions();
}

// ---- Keyboard + scanner ---------------------------------------------------
input.addEventListener('keydown', (e) => {
  const items = Array.from(suggestions.querySelectorAll('li[role="option"]'));

  if (e.key === 'ArrowDown') {
    e.preventDefault();
    if (!items.length) return;
    activeIndex = (activeIndex + 1) % items.length;
    highlight(items);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (!items.length) return;
    activeIndex = (activeIndex - 1 + items.length) % items.length;
    highlight(items);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    clearTimeout(debounceTimer);
    const raw = input.value.trim();
    // A QR tag scanned with an Enter suffix is a binding scan, not a JTC.
    if (isQrToken(raw)) { bindingScan(raw); input.value = ''; return; }
    // Highlighted suggestion wins; otherwise take the raw value.
    // Barcode scanners type the whole code then send Enter — this loads it.
    const cursor = items[activeIndex]?.dataset.nextCursor;
    if (cursor) {
      void runSearch(raw, cursor);
    } else if (activeIndex >= 0 && currentList[activeIndex]) {
      selectJtc(currentList[activeIndex].jtcNo);
    } else if (raw) {
      if (burstLen >= SCAN_MIN_LEN || isJtcBarcode(raw)) void acceptScan(raw);
      else selectJtc(raw);
    }
  } else if (e.key === 'Escape') {
    hideSuggestions();
    scheduleStageScroll(true);
  }
});

function highlight(items) {
  items.forEach((li, i) =>
    li.setAttribute('aria-selected', i === activeIndex ? 'true' : 'false')
  );
  if (activeIndex >= 0) items[activeIndex].scrollIntoView({ block: 'nearest' });
}

// ---- Load + render a record -----------------------------------------------
// Fetches one record. Returns null when the JTC simply isn't there (404);
// throws for real failures so callers can report them.
async function loadJtc(jtcNo) {
  const res = await fetch('/api/jtc?no=' + encodeURIComponent(jtcNo));
  if (res.status === 404) return null;
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || 'Lookup failed');
  }
  return res.json();
}

async function selectJtc(jtcNo) {
  if (!currentLocation) return;
  const loc = currentLocation, epoch = locationEpoch;
  hideSuggestions();
  input.value = jtcNo;
  setStatus('Loading ' + jtcNo + '…');
  try {
    const record = await loadJtc(jtcNo);
    if (!sameLocation(loc, epoch)) return;
    if (!record) {
      showEmpty();
      setStatus('No job found for ' + jtcNo, true);
      return;
    }
    // QR-gated tab: ENTERING a JTC (typed + Enter, or a suggestion click) STAGES
    // it and lets the binding list drive the (single) preview — so don't renderLabel
    // here (that was the second, conflicting draw). Non-QR tabs render as before.
    if (hasBindingGate()) {
      enqueuePrint(jtcNo, { fromScan: false });
    } else {
      renderLabel(record);
      setStatus('');
    }
    // Blur + hide the dropdown so the preview stays clear (same as the scan path).
    // The next scan replaces the value via global capture — nothing lost by not
    // keeping the field selected.
    settleAfterScan();
  } catch (e) {
    if (!sameLocation(loc, epoch)) return;
    showEmpty();
    setStatus(e.message, true);
  }
}

async function renderLabel(r) {
  currentJtc = r.jtcNo || null;
  manualJobQueued = false;
  setPreviewExpanded(false);
  hideTspl();
  emptyState.hidden = true;
  label.hidden = false;
  actions.hidden = false;
  updateOperatorGuide();
  // Draw the preview from the live template model so it matches the printed
  // label's geometry (positions + dimensions) for the selected destination.
  const model = await renderLabelPreview(currentJtc, labelMount, currentLocation);
  if (model) showProvenance(model);
}

// When the shown label was resolved from another JTC (Welding Leak-Test -> its
// Painting parent), tell the operator what they're actually looking at + printing.
function showProvenance(model) {
  if (model?.sourceJtc) {
    previewNote.hidden = false;
    previewNote.textContent =
      'Showing Painting Line label ' + (model.printJtc || '') + ' — from Welding JTC ' + model.sourceJtc;
  } else {
    previewNote.hidden = true;
    previewNote.textContent = '';
  }
}

function showEmpty() {
  currentJtc = null;
  manualJobQueued = false;
  setPreviewExpanded(false);
  label.hidden = true;
  actions.hidden = true;
  emptyState.hidden = false;
  showProvenance(null);
  updateOperatorGuide();
}

function formatDate(v) {
  if (!v) return '';
  // Pass through strings already formatted like dd/mm/yyyy.
  if (typeof v === 'string' && v.includes('/')) return v;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return dd + '/' + mm + '/' + d.getFullYear();
}

function setStatus(msg, isError) {
  statusEl.textContent = msg || '';
  statusEl.classList.toggle('error', !!isError);
}

// ---- Actions --------------------------------------------------------------
let currentJtc = null;

// Manual print: the button queues the currently-shown JTC. On a QR-gated tab it
// instead releases the bound job (gated — disabled until both tags are scanned).
printBtn.addEventListener('click', () => {
  if (hasBindingGate()) { bindingReleasePrint(); return; }
  if (!currentJtc) return;
  enqueuePrint(currentJtc, { fromScan: false });
});

/*
 * Queue a print. Both the scan path and the Print Label button funnel through
 * here, so a job is never printed directly — it always joins the resilient queue
 * that survives printer stalls and power cuts. `fromScan` only tweaks the wording.
 */
async function enqueuePrint(jtcNo, { fromScan } = {}) {
  if (!currentLocation) return;
  const loc = currentLocation, epoch = locationEpoch;
  try {
    const res = await fetch('/api/print', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jtcNo, location: loc.id }),
    });
    const body = await res.json().catch(() => ({}));
    if (!sameLocation(loc, epoch)) { refreshQueue(); return; }
    if (!res.ok || !body.success) throw new Error(body.error || 'Could not queue');
    // QR-gated tab: the server STAGED the job instead of queuing it. Surface the
    // task-list so the operator can bind the required QRs and confirm print.
    if (body.binding) {
      // Select the just-staged job so its (single) preview shows and scans target it.
      if (body.id != null) selectedBindingId = body.id;
      bindingCleared = false;
      setStatus(body.alreadyQueued ? 'Work Order reopened. Its labels were already queued.' : bindingStatus(loc, true));
      await refreshBinding();
      return;
    }
    const verb = fromScan ? 'Scanned & queued' : 'Queued';
    const queued = body.printJtc || jtcNo;
    if (currentJtc && [jtcNo, queued, body.sourceJtc].includes(currentJtc)) {
      manualJobQueued = true;
      updateOperatorGuide();
    }
    // If a Welding JTC resolved to its Painting parent, say so.
    const from = body.sourceJtc ? ' (painting of ' + body.sourceJtc + ')' : '';
    setStatus(body.paused
      ? verb + ' ' + queued + from + ' — queue is paused, press Resume to print.'
      : verb + ' ' + queued + from + ' for printing.');
    refreshQueue();
  } catch (e) {
    if (sameLocation(loc, epoch)) setStatus(e.message, true);
  }
}

// Fetch the rendered TSPL for the current JTC + destination into the panel.
async function refreshTspl() {
  const res = await fetch('/api/print/preview?no=' + encodeURIComponent(currentJtc) + locQuery() + bindingPreviewQuery());
  const text = await res.text();
  if (!res.ok) throw new Error(text || 'Preview failed');
  tsplView.textContent = text;
}

// Toggle the TSPL preview panel; fetch the rendered code on open.
previewBtn.addEventListener('click', async () => {
  if (!currentJtc) return;
  if (!tsplPanel.hidden) { hideTspl(); return; }
  previewBtn.disabled = true;
  try {
    await refreshTspl();
    tsplPanel.hidden = false;
    previewBtn.textContent = 'Hide TSPL';
  } catch (e) {
    setStatus(e.message, true);
  } finally {
    previewBtn.disabled = false;
  }
});

tsplCopy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(tsplView.textContent);
    tsplCopy.textContent = 'Copied';
    setTimeout(() => { tsplCopy.textContent = 'Copy'; }, 1500);
  } catch (_) {
    tsplCopy.textContent = 'Copy failed';
    setTimeout(() => { tsplCopy.textContent = 'Copy'; }, 1500);
  }
});

function hideTspl() {
  tsplPanel.hidden = true;
  previewBtn.textContent = 'Preview TSPL';
}

// Pull the latest label design from the MES on demand.
reloadTplBtn.addEventListener('click', async () => {
  reloadTplBtn.disabled = true;
  const original = reloadTplBtn.textContent;
  reloadTplBtn.textContent = 'Reloading…';
  try {
    const res = await fetch('/api/template/reload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ location: currentLocation?.id }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.success) throw new Error(body.error || 'Reload failed');
    const when = body.updatedAt ? ' · updated ' + formatDate(body.updatedAt) : '';
    setStatus('Template reloaded' + (body.name ? ': ' + body.name : '') + when + '.');
    // Reflect the new design: redraw the label, and the TSPL panel if it's open.
    if (currentJtc) {
      renderLabelPreview(currentJtc, labelMount, currentLocation, bindingPreviewQuery());
      if (!tsplPanel.hidden) await refreshTspl();
    }
  } catch (e) {
    setStatus(e.message, true);
  } finally {
    reloadTplBtn.disabled = false;
    reloadTplBtn.textContent = original;
  }
});

clearBtn.addEventListener('click', () => {
  // Clear resets ONLY the JTC field + preview. It does NOT clear the binding queue —
  // staged jobs persist; on a QR tab this just deselects (blank preview, rows stay).
  // Remove staged jobs individually with the ✕ on each row.
  if (hasBindingGate()) {
    selectedBindingId = null;
    selectedBinding = null;
    selectedPair = null;
    bindingPreview = null;
    bindingCleared = true;
    refreshBinding();   // re-render the rows unselected
  }
  input.value = '';
  showEmpty();
  hideTspl();
  setStatus('');
  hideSuggestions();
  input.focus();
});

// Close the search controls when clicking away.
document.addEventListener('click', (e) => {
  if (!e.target.closest('.search__box')) hideSuggestions();
});

// ---- Print queue ----------------------------------------------------------
/*
 * Shows what's waiting so an operator knows what prints next, and surfaces the
 * paused state after a stall (label/ribbon out, power/comms drop) with a Resume
 * button. The queue lives on the server and survives restarts; we just poll it.
 */
const queuePanel = document.getElementById('queuePanel');
const queueList = document.getElementById('queueList');
const queueState = document.getElementById('queueState');
const queueBanner = document.getElementById('queueBanner');
const autoState = document.getElementById('autoState');
const resumeBtn = document.getElementById('resumeBtn');
const pauseBtn = document.getElementById('pauseBtn');
const clearQueueBtn = document.getElementById('clearQueueBtn');
const clearAllBtn = document.getElementById('clearAllBtn');
const clearSpoolerBtn = document.getElementById('clearSpoolerBtn');

// Latest auto-print watcher status (null until first /api/auto poll). Kept here
// so renderQueue can keep the panel visible while the station is auto-watching,
// even when the queue itself is momentarily empty.
let autoStatus = null;

// Honest wording: the app only knows a label was handed to the printer (left
// the spooler), NOT that it physically came out — media-out is invisible to
// Windows here. So a finished job is "Sent to printer", never a definitive
// "Printed"; anything not out yet reads as clearly not-done.
const STATUS_LABEL = {
  queued: 'Waiting',
  submitting: 'Sending…',
  review: 'Check print outcome',
  printing: 'Sending…',
  done: 'Sent to printer',
  error: 'Not printed',
};

async function refreshQueue() {
  let q;
  try {
    q = await (await fetch('/api/queue')).json();
  } catch (_) {
    return; // transient; the poll will retry
  }
  renderQueue(q);
}

let selectedQueueKey = null;
const queuePrinter = document.getElementById('queuePrinter');
let latestQueue = null;
const reprintsInFlight = new Set();
const queueReprintStatus = document.getElementById('queueReprintStatus');
const bindingReprintStatus = document.getElementById('bindingReprintStatus');
const isPendingPrint = (j) => ['queued', 'submitting', 'printing', 'review'].includes(j.status);
queuePrinter.addEventListener('change', () => {
  selectedQueueKey = queuePrinter.value || null;
  if (latestQueue) renderQueue(latestQueue);
});

function renderQueue(q) {
  latestQueue = q;
  updatePairReprintButtons();
  if (!Array.isArray(q.queues)) {
    queuePanel.hidden = false; queueBanner.hidden = false;
    queueBanner.textContent = 'Restart fg-print-ui to load the updated printer queues.';
    resumeBtn.hidden = pauseBtn.hidden = clearQueueBtn.hidden = clearAllBtn.hidden = true;
    clearSpoolerBtn.disabled = true;
    return;
  }
  const queues = q.queues || [];
  if (!queues.some((lane) => lane.key === selectedQueueKey)) {
    selectedQueueKey = queues.find((lane) => q.jobs.some((j) => j.queueKey === lane.key && j.printerId === currentLocation?.printerId))?.key
      || queues.find((lane) => lane.pending)?.key || queues[0]?.key || null;
  }
  queuePrinter.replaceChildren();
  for (const lane of queues) {
    const option = document.createElement('option');
    option.value = lane.key;
    option.textContent = lane.name + ' · ' + lane.pending + ' waiting' + (lane.paused ? ' · paused' : '');
    queuePrinter.appendChild(option);
  }
  queuePrinter.value = selectedQueueKey || '';
  const lane = queues.find((x) => x.key === selectedQueueKey);
  const jobs = q.jobs.filter((j) => j.queueKey === selectedQueueKey);
  const pending = jobs.filter(isPendingPrint);
  const hasProtectedWorkOrders = jobs.some((j) => j.protectedFromClear);
  const autoWatching = !!(autoStatus?.enabled && autoStatus?.started);
  queuePanel.hidden = !q.jobs.length && !q.fault && !autoWatching;
  const held = !!lane?.paused;
  queueState.textContent = q.fault ? 'Storage error' : held && pending.length ? 'Paused · ' + pending.length + ' waiting'
    : pending.length ? 'Processing · ' + pending.length + ' waiting' : 'Idle';
  queueState.className = 'queue__state' + (held || q.fault ? ' queue__state--paused' : pending.length ? ' queue__state--busy' : '');
  queueBanner.hidden = !q.fault && !(held && pending.length);
  queueBanner.textContent = q.fault || pending[0]?.error || 'This printer is paused. Check it, then Resume.';
  resumeBtn.hidden = !(held && pending.length);
  resumeBtn.disabled = pending.some((j) => j.status === 'review') || !!q.fault;
  pauseBtn.hidden = held || !pending.length;
  clearQueueBtn.hidden = !jobs.some((j) => !isPendingPrint(j) && !j.protectedFromClear);
  clearAllBtn.hidden = !pending.length;
  clearAllBtn.disabled = hasProtectedWorkOrders;
  clearAllBtn.title = hasProtectedWorkOrders ? 'Send or retry the remaining Work Order labels before clearing this queue.' : '';
  clearSpoolerBtn.disabled = !selectedQueueKey || !!q.fault;
  queueList.replaceChildren();
  const finished = jobs.filter((j) => !isPendingPrint(j)).reverse();
  const rows = pending.map((j, i) => ({ j, num: i + 1 })).concat(finished.map((j) => ({ j, num: null })));
  for (const { j, num } of rows) {
    const li = document.createElement('li');
    li.className = 'q-item q-' + j.status + (j.error ? ' q-problem' : '');
    const n = document.createElement('span'); n.className = 'q-num'; n.textContent = num ? '#' + num : '';
    const details = document.createElement('div'); details.className = 'q-jtcwrap';
    const title = document.createElement('span'); title.className = 'q-jtc'; title.textContent = j.jtcNo; details.appendChild(title);
    if (j.sourceJtc) { const from = document.createElement('span'); from.className = 'q-source'; from.textContent = '↳ from ' + j.sourceJtc; details.appendChild(from); }
    if (j.reprintOf) {
      const copy = document.createElement('span');
      copy.className = 'q-source';
      copy.textContent = 'Reprint';
      details.appendChild(copy);
    }
    if (j.splitPart || j.workOrderQty != null) {
      const part = document.createElement('span'); part.className = 'q-source';
      part.textContent = j.splitPart ? splitPartTitle(j.splitPart) : 'Qty ' + j.workOrderQty;
      details.appendChild(part);
    }
    if (j.status === 'review' || ((j.splitPart || j.workOrderQty != null) && j.status === 'error')) {
      const controls = document.createElement('div'); controls.className = 'q-review-actions';
      const decisions = j.status === 'review' ? [['sent', 'Mark as sent'], ['retry', 'Retry after checking']] : [['retry', 'Retry label']];
      for (const [decision, text] of decisions) {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'btn btn--ghost'; button.textContent = text;
        button.addEventListener('click', async () => {
          const question = decision === 'sent' ? 'Confirm this label already came out? The job will be marked sent.'
            : 'Have you checked that this label did not print and cleared any remaining spool job? Retrying may produce a duplicate if it already printed.';
          if (j.status === 'review' && !confirm(question)) return;
          if (await queueAction('resolve', { id: j.id, decision })) {
            setStatus(decision === 'retry' ? 'Retry prepared. Press Resume when the printer is ready.' : 'Job marked as sent. Resume this printer to continue.');
          }
        });
        controls.appendChild(button);
      }
      details.appendChild(controls);
    }
    if (j.canReprint && !j.splitPart) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn--sm btn--ghost';
      button.textContent = 'Reprint';
      button.disabled = reprintsInFlight.has(j.id) || !!q.fault;
      button.addEventListener('click', () => reprintQueueItem(j, button));
      details.appendChild(button);
    }
    const type = document.createElement('span'); type.className = 'q-type'; type.textContent = locationName[j.location] || j.location || '';
    const status = document.createElement('span'); status.className = 'q-status';
    status.textContent = (STATUS_LABEL[j.status] || j.status) + (j.error ? ': ' + j.error : '');
    li.append(n, details, type, status); queueList.appendChild(li);
  }
}

function updatePairReprintButtons() {
  for (const button of bindingList.querySelectorAll('[data-pair-reprint]')) {
    const job = pairReprintJob(Number(button.dataset.pairReprint));
    button.disabled = !job?.canReprint || !!latestQueue?.fault || reprintsInFlight.has(job.id);
    button.title = job?.canReprint ? 'Queue one extra copy'
      : job ? 'Available after the label is sent to the printer'
        : button.dataset.pairReprint ? 'Original print data is unavailable'
          : 'Bind this pair and send its label to the printer first';
  }
}

function pairReprintJob(id) {
  return latestQueue?.jobs?.find((job) => job.id === id)
    || selectedBinding?.parts?.find((part) => part.printJobId === id)?.archivedReprint;
}

async function reprintQueueItem(job, button, feedback = queueReprintStatus) {
  if (reprintsInFlight.has(job.id)) return;
  const bindingId = selectedBinding?.id;
  const pair = job.splitPart ? ' · ' + splitPartTitle(job.splitPart) : '';
  if (!confirm('Queue one extra copy of ' + job.jtcNo + pair + ' on ' + job.printerName + '?')) return;
  reprintsInFlight.add(job.id);
  button.disabled = true;
  feedback.hidden = true;
  try {
    const response = await fetch('/api/queue/reprint', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: job.id }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not queue the reprint.');
    feedback.classList.remove('error');
    feedback.textContent = 'Reprint queued for ' + job.jtcNo + pair + '.';
    renderQueue(result);
  } catch (error) {
    feedback.classList.add('error');
    feedback.textContent = error.message;
  } finally {
    reprintsInFlight.delete(job.id);
    feedback.hidden = feedback === bindingReprintStatus && selectedBinding?.id !== bindingId;
    if (latestQueue) renderQueue(latestQueue);
    scheduleStageScroll(true);
  }
}

async function queueAction(path, body = {}) {
  try {
    const response = await fetch('/api/queue/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ queueKey: selectedQueueKey, ...body }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Queue action failed');
    renderQueue(result);
    if (path === 'clear' || path === 'clear-all') void refreshBinding();
    return true;
  } catch (e) {
    setStatus('Queue action failed: ' + e.message, true);
    return false;
  }
}

resumeBtn.addEventListener('click', () => queueAction('resume'));
pauseBtn.addEventListener('click', () => queueAction('pause'));
clearQueueBtn.addEventListener('click', () => queueAction('clear'));
// Destructive: drops jobs still waiting to print, so confirm first.
clearAllBtn.addEventListener('click', () => {
  if (confirm('Clear waiting and finished jobs for this printer? In-flight jobs must be resolved first.')) {
    queueAction('clear-all');
  }
});

// Purge a stuck Windows spool job for this tab's printer — no Windows settings.
// Clears the printer's OS spooler only; it does NOT drop our own queued jobs.
const SPOOLER_REASON = {
  'remote-agent': "This printer isn't on this PC — clear it on that machine.",
  'agent-unreachable': 'Print agent not reachable — is it running?',
  'no-printer': 'No printer found for this tab.',
};
clearSpoolerBtn.addEventListener('click', async () => {
  if (!confirm('Clear the Windows spooler for the selected printer? Check affected labels before retrying any print.')) return;
  clearSpoolerBtn.disabled = true;
  setStatus('Clearing printer spooler…');
  try {
    const response = await fetch('/api/queue/clear-spooler', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Print-UI-Settings': '1' },
      body: JSON.stringify({ location: currentLocation?.id, queueKey: selectedQueueKey }),
    });
    const r = await response.json();
    if (!response.ok) throw new Error(r.error || 'Could not clear the spooler');
    if (r.queue) renderQueue(r.queue);
    if (r.ok) setStatus(r.empty ? 'Printer spooler cleared.' : 'Spooler clear sent — still draining.');
    else setStatus(SPOOLER_REASON[r.reason] || 'Could not clear the spooler.', true);
  } catch (e) {
    setStatus('Clear spooler failed: ' + e.message, true);
  } finally {
    clearSpoolerBtn.disabled = false;
  }
});

// ---- Auto-print status badge ----------------------------------------------
// Shows whether THIS station is auto-watching for completed jobs, which
// destinations it serves, and when it last checked — so an operator can see the
// hands-free path is armed without reading logs.
async function refreshAuto() {
  try {
    autoStatus = await (await fetch('/api/auto')).json();
  } catch (_) {
    return; // transient; the poll will retry
  }
  renderAuto();
}

function renderAuto() {
  if (!autoStatus?.enabled) { autoState.hidden = true; return; }
  autoState.hidden = false;
  const names = (autoStatus.ownedLocations || [])
    .map((id) => locationName[id] || id)
    .join(', ') || '(none configured)';
  const t = autoStatus.lastPoll ? new Date(autoStatus.lastPoll).toLocaleTimeString() : '—';
  let txt = 'Auto-print: watching ' + names + ' · checked ' + t;
  autoState.classList.toggle('queue__auto--err', !!autoStatus.lastError);
  if (autoStatus.lastError) txt += ' · error';
  autoState.textContent = txt;
  autoState.title = autoStatus.lastError || '';
}

refreshQueue();
setInterval(refreshQueue, 2000);
refreshAuto();
setInterval(refreshAuto, 5000);

// ---- QR binding gate (phase 2) --------------------------------------------
/*
 * On a requireQrBinding tab, a job is STAGED (by the auto-watcher or a manual
 * scan) and shown here as a task-list. The operator scans this workcell's Green
 * (Start) and Red (End) engraved QR tags; only when both validate does the label
 * go to the print queue. A wrong/other-workcell tag is rejected (no lockout).
 * QR tags scan as a bare 4-digit number `WDSS` (W=workcell, D=1 Start/2 End,
 * SS=sequence; Start/End must share SS), which the scan handlers route here.
 */
const bindingPanel = document.getElementById('bindingPanel');
const bindingTitle = document.getElementById('bindingTitle');
const bindingNote = document.getElementById('bindingNote');
const bindingList = document.getElementById('bindingList');
const completedBindings = document.getElementById('completedBindings');
const completedBindingsToggle = document.getElementById('completedBindingsToggle');
const bindingState = document.getElementById('bindingState');
const bindingError = document.getElementById('bindingError');
const workOrderLayout = document.getElementById('workOrderLayout');
const workOrderLabelCount = document.getElementById('workOrderLabelCount');
const workOrderLayoutNote = document.getElementById('workOrderLayoutNote');
const splitForm = document.getElementById('splitForm');
const splitQuantityOne = document.getElementById('splitQuantityOne');
const splitQuantityTwo = document.getElementById('splitQuantityTwo');
const splitTotalNote = document.getElementById('splitTotalNote');
const saveSplit = document.getElementById('saveSplit');
const cancelSplit = document.getElementById('cancelSplit');

// Bare QR values are routed to a binding only while a job is editable.
// The *j-prefixed job barcode always goes through exact JTC lookup.
const QR_TOKEN_RE = /^\d[12]\d{2}$/;
const REWORK_QR_TOKEN_RE = /^03\d{2}$/;
function isQrToken(v) {
  if (!selectedBinding || selectedBinding.printed) return false;
  const mode = bindingModeFor();
  const value = String(v || '').trim();
  return mode === 'rework'
    ? REWORK_QR_TOKEN_RE.test(value)
    : mode === 'normal' && QR_TOKEN_RE.test(value);
}

let bindingReleasing = false; // prevents a second confirmation while a print request is in flight
let selectedBindingId = null; // which staged item the preview + scan + print target
let bindingCleared = false;   // Clear deselects (blank preview) without touching the queue
let lastMaxBindingId = 0;     // detect newly-staged jobs (ids ascend) to re-surface them
let selectedBinding = null;
let selectedPair = null;
let showCompletedBindings = false;
let bindingPreview = null;
let renderedBindingKey = '';
let bindingReadVersion = 0;
let splitEdit = null;
let layoutSaving = null;

function syncSplitEditor(job) {
  const editable = job?.splitEditable === true;
  if (!editable || splitEdit?.id !== job.id) splitEdit = null;
  workOrderLayout.hidden = !job?.labelCount;
  if (job?.labelCount) {
    workOrderLabelCount.value = layoutSaving?.id === job.id ? layoutSaving.labelCount : job.labelCount;
    workOrderLabelCount.disabled = !job.labelCountEditable || bindingReleasing || !!layoutSaving || !!splitEdit;
    workOrderLayoutNote.textContent = job.labelCount === 1 ? 'Full job quantity: ' + job.splitTotal : '';
  }
  splitForm.hidden = !editable;
  if (!editable) return;
  splitQuantityOne.max = job.splitTotal - 1;
  if (!splitEdit && splitQuantityOne.value !== String(job.parts[0].qty)) splitQuantityOne.value = job.parts[0].qty;
  const remaining = splitQuantityOne.validity.valid ? String(job.splitTotal - splitQuantityOne.valueAsNumber) : '—';
  if (splitQuantityTwo.value !== remaining) splitQuantityTwo.value = remaining;
  splitQuantityOne.disabled = bindingReleasing || !!layoutSaving || !!splitEdit?.saving;
  saveSplit.disabled = cancelSplit.disabled = !splitEdit || !!splitEdit.saving;
  splitTotalNote.textContent = `Job total: ${job.splitTotal}.` + (splitEdit ? ' Apply or cancel changes to continue scanning.' : '');
}

workOrderLabelCount.addEventListener('change', async () => {
  const job = selectedBinding;
  if (!job?.labelCountEditable || layoutSaving || bindingReleasing || splitEdit) return;
  const loc = currentLocation, epoch = locationEpoch;
  const labelCount = Number(workOrderLabelCount.value);
  layoutSaving = { id: job.id, labelCount };
  syncSplitEditor(job);
  printBtn.disabled = true;
  try {
    const res = await fetch('/api/binding/label-count', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ location: loc.id, id: job.id, labelCount, previousLabelCount: job.labelCount }),
    });
    const body = await res.json();
    if (!sameLocation(loc, epoch)) return;
    if (!res.ok) throw new Error(body.error || 'Could not change the label count.');
    bindingReadVersion++;
    layoutSaving = null;
    hideBindingError();
    renderBinding(body.jobs);
  } catch (err) {
    if (sameLocation(loc, epoch)) {
      showBindingError(err.message);
      await refreshBinding();
    }
  } finally {
    layoutSaving = null;
    syncSplitEditor(selectedBinding);
    if (sameLocation(loc, epoch)) input.focus({ preventScroll: true });
  }
});

splitQuantityOne.addEventListener('input', () => {
  if (!selectedBinding?.splitEditable || bindingReleasing || layoutSaving) return;
  splitEdit ??= { id: selectedBinding.id, total: selectedBinding.splitTotal, previousQty: selectedBinding.parts[0].qty, saving: false };
  syncSplitEditor(selectedBinding);
  printBtn.disabled = true;
});
cancelSplit.addEventListener('click', () => {
  splitEdit = null;
  syncSplitEditor(selectedBinding);
  input.focus({ preventScroll: true });
  scheduleStageScroll(true);
  void refreshBinding();
});
splitForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const edit = splitEdit;
  if (!edit || edit.saving || !splitQuantityOne.reportValidity()) return;
  const loc = currentLocation, epoch = locationEpoch, partOneQty = splitQuantityOne.valueAsNumber;
  edit.saving = true;
  syncSplitEditor(selectedBinding);
  try {
    const res = await fetch('/api/binding/split', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ location: loc.id, id: edit.id, partOneQty, previousQty: edit.previousQty }),
    });
    const body = await res.json();
    if (!sameLocation(loc, epoch) || splitEdit !== edit) return;
    if (!res.ok) throw new Error(body.error || 'Could not apply the split.');
    bindingReadVersion++;
    splitEdit = null;
    hideBindingError();
    setStatus(`Split saved: ${partOneQty} + ${edit.total - partOneQty}.`);
    renderBinding(body.jobs);
    input.focus({ preventScroll: true });
  } catch (err) {
    if (sameLocation(loc, epoch) && splitEdit === edit) {
      showBindingError(err.message);
      await refreshBinding();
    }
  } finally {
    if (splitEdit === edit) {
      edit.saving = false;
      syncSplitEditor(selectedBinding);
    }
  }
});

function splitPartTitle(part) { return 'Pair ' + part.number + ' of 2 · Qty ' + part.qty; }
function bindingPreviewQuery() {
  if (!bindingPreview) return '';
  return '&bindingId=' + bindingPreview.id + (bindingPreview.part ? '&part=' + bindingPreview.part : '');
}
function activeSplitPart(job) {
  if (!job?.parts) return null;
  const chosen = selectedPair?.id === job.id
    ? job.parts.find((part) => part.number === selectedPair.number && part.printJobId == null)
    : null;
  return chosen || job.parts.find((part) => part.number === job.currentPart);
}

function renderSplitPairs(job, selected, jobs) {
  const cards = document.createElement('ol');
  cards.className = 'b-pairs';
  cards.setAttribute('aria-label', 'QR pairs');
  const active = selected ? activeSplitPart(job) : null;

  for (const part of job.parts) {
    const current = !job.splitNeedsRefresh && part === active;
    const ready = !!(part.startTag && part.endTag);
    const card = document.createElement('li');
    card.className = 'b-pair';
    if (current) {
      card.classList.add('b-pair--current');
      card.setAttribute('aria-current', 'step');
    }
    if (current && !ready) card.classList.add('b-pair--scanning');

    const heading = document.createElement('div');
    heading.className = 'b-pair__heading';
    const title = document.createElement('strong');
    title.textContent = 'Pair ' + part.number + ' of 2';
    const quantity = document.createElement('span');
    quantity.className = 'b-pair__qty';
    quantity.textContent = job.splitNeedsRefresh ? 'Qty —' : 'Qty ' + part.qty;
    heading.append(title, quantity);

    const status = document.createElement('span');
    status.className = 'b-pair__status';
    if (ready) status.textContent = 'Bind complete';
    else if (current) status.textContent = 'Scan now';
    else status.textContent = job.splitNeedsRefresh ? 'Rescan JTC' : 'Waiting for scans';
    card.append(heading, status);

    if (current || part.startTag || part.endTag) {
      const tasks = document.createElement('div');
      tasks.className = 'b-tasks';
      tasks.append(
        taskPill('green', 'Green · Start', !!part.startTag, part.startTag ? String(part.startTag).padStart(4, '0') : ''),
        taskPill('red', 'Red · End', !!part.endTag, part.endTag ? String(part.endTag).padStart(4, '0') : '')
      );
      card.appendChild(tasks);
    }
    const controls = document.createElement('div');
    controls.className = 'b-pair__actions';
    if (selected && job.printed) {
      const preview = document.createElement('button');
      preview.type = 'button';
      preview.className = 'btn btn--ghost b-pair__preview';
      preview.textContent = 'Preview Pair ' + part.number;
      preview.setAttribute('aria-pressed', String(bindingPreview.part === part.number));
      preview.addEventListener('click', (event) => {
        event.stopPropagation();
        bindingPreview.part = part.number;
        renderBinding(jobs);
      });
      controls.appendChild(preview);
    }
    if (selected) {
      if (!current && part.printJobId == null && !job.splitNeedsRefresh) {
        const choose = document.createElement('button');
        choose.type = 'button';
        choose.className = 'btn btn--ghost';
        choose.dataset.choosePair = String(part.number);
        choose.textContent = 'Select Pair ' + part.number;
        choose.disabled = bindingReleasing || !!layoutSaving || !!splitEdit;
        choose.addEventListener('click', (event) => {
          event.stopPropagation();
          if (bindingReleasing || layoutSaving || splitEdit) return;
          selectedPair = { id: job.id, number: part.number };
          hideBindingError();
          hideSuggestions();
          renderBinding(jobs);
          input.focus({ preventScroll: true });
        });
        controls.appendChild(choose);
      }
      const reprint = document.createElement('button');
      reprint.type = 'button';
      reprint.className = 'btn btn--ghost';
      reprint.textContent = 'Reprint';
      reprint.setAttribute('aria-label', 'Reprint Pair ' + part.number);
      reprint.dataset.pairReprint = part.printJobId ?? '';
      reprint.disabled = true;
      reprint.addEventListener('click', (event) => {
        event.stopPropagation();
        const original = pairReprintJob(part.printJobId);
        if (original?.canReprint) void reprintQueueItem(original, reprint, bindingReprintStatus);
      });
      controls.appendChild(reprint);
      card.appendChild(controls);
    }
    cards.appendChild(card);
  }
  return cards;
}

async function refreshBinding() {
  if (!hasBindingGate()) { renderBinding([]); return; }
  const loc = currentLocation, epoch = locationEpoch, version = ++bindingReadVersion;
  try {
    const query = new URLSearchParams({ location: loc.id });
    if (selectedBindingId != null) query.set('id', selectedBindingId);
    const r = await (await fetch('/api/binding?' + query)).json();
    if (!sameLocation(loc, epoch) || version !== bindingReadVersion) return;
    renderBinding(r.jobs || []);
  } catch (_) { /* transient; the poll retries */ }
}

function renderBinding(jobs) {
  // Non-QR tab (or none staged): keep the panel hidden and the Print button normal.
  const mode = bindingModeFor();
  const rework = mode === 'rework';
  if (!mode) {
    syncSplitEditor(null);
    bindingPanel.hidden = true;
    printBtn.disabled = false;
    printBtn.textContent = 'Print label';
    updateOperatorGuide();
    return;
  }
  bindingTitle.textContent = rework ? 'Rework QR binding required' : 'QR binding required';
  bindingNote.textContent = bindingInstructions();
  bindingPanel.hidden = jobs.length === 0;

  // A newly-staged job (ids ascend) re-surfaces the preview even after a Clear.
  const maxId = jobs.reduce((m, j) => Math.max(m, j.id), 0);
  if (maxId > lastMaxBindingId) {
    lastMaxBindingId = maxId;
    bindingCleared = false;
    hideBindingError();
  }

  // The SELECTED item drives everything (one preview, one scan/print target).
  // Prefer unfinished binding work when there is no selection. Clear leaves
  // nothing selected so the operator can start a new JTC.
  let sel = jobs.find((j) => j.id === selectedBindingId);
  if (!sel && !bindingCleared) {
    sel = jobs.find((j) => !j.printed && j.parts?.some((part) => part.printJobId != null))
      || jobs.find((j) => !j.printed) || jobs.at(-1) || null;
  }
  selectedBindingId = sel?.id ?? null;
  if (selectedBinding?.id !== sel?.id) bindingReprintStatus.hidden = true;
  if (selectedPair && (selectedPair.id !== sel?.id || !sel.parts?.some((part) => part.number === selectedPair.number && part.printJobId == null))) {
    selectedPair = null;
  }
  selectedBinding = sel || null;
  syncSplitEditor(selectedBinding);
  const activePart = activeSplitPart(sel);
  if (sel?.parts) {
    const stage = activePart?.number ?? 0;
    if (bindingPreview?.id !== sel.id || bindingPreview.stage !== stage) {
      bindingPreview = { id: sel.id, stage, part: activePart?.number ?? (bindingPreview?.id === sel.id ? bindingPreview.part : 2) };
    }
  } else {
    bindingPreview = sel && !rework && (sel.labelCount === 1 || String(currentLocation?.templateId) === '1') ? { id: sel.id } : null;
  }

  // ONE preview, driven ONLY by the selected item (never by a separate manual
  // render — that was the double-preview bug). Render from the welding JTC
  // (sourceJtc) so the server applies welding->painting + SB prepend and returns
  // provenance. Guard on currentJtc so we don't redraw what's already shown.
  const previewJtc = sel ? (sel.sourceJtc || sel.paintingJtc) : null;
  const previewQuery = bindingPreviewQuery();
  const tags = bindingPreview && (sel.parts ? sel.parts.find((part) => part.number === bindingPreview.part) : sel);
  const qrError = sel?.qrReadError || '';
  const renderKey = tags ? `${previewQuery}|${tags.startTag ?? ''}|${tags.endTag ?? ''}|${tags.qty ?? sel.splitTotal ?? ''}|${qrError}` : previewQuery;
  if (previewJtc && (previewJtc !== currentJtc || renderedBindingKey !== renderKey)) {
    if (previewJtc !== currentJtc) setPreviewExpanded(false);
    renderedBindingKey = renderKey;
    currentJtc = previewJtc;
    emptyState.hidden = true;
    label.hidden = false;
    actions.hidden = false;
    renderLabelPreview(previewJtc, labelMount, currentLocation, previewQuery)
      .then((model) => {
        if (model) {
          showProvenance(model);
          scheduleStageScroll();
        }
      });
    if (!tsplPanel.hidden) void refreshTspl();
  } else if (!previewJtc && !label.hidden) {
    showEmpty();
    hideTspl();
  }

  // Gate the Print button + header to the SELECTED item.
  if (sel?.parts) {
    const ready = !!(activePart?.startTag && activePart.endTag);
    printBtn.disabled = !ready || bindingReleasing || !!splitEdit || !!layoutSaving || sel.splitNeedsRefresh;
    printBtn.textContent = activePart ? (ready ? 'Confirm print · Pair ' + activePart.number : 'Awaiting QR scans') : 'Both pairs queued';
    bindingState.textContent = sel.splitNeedsRefresh ? 'Job quantity needed'
      : sel.printed ? 'Bind complete' : ready ? 'Ready to confirm' : activePart ? splitPartTitle(activePart) : '';
    bindingNote.textContent = activePart
      ? (ready ? 'Review the QRs for this pair. Rescan a tag to replace it, or select Confirm print.'
        : 'Scan Green Start and Red End for Pair ' + activePart.number + '.')
      : 'Reprint becomes available on each pair after its label is sent. Check the print queue for delivery status or to retry.';
    if (activePart && sel.parts.every((part) => part.printJobId == null)) bindingNote.textContent += ' You can select either pair.';
    if (sel.splitNeedsRefresh) bindingNote.textContent = 'Rescan this JTC to load its job quantity before printing.';
  } else if (sel) {
    const complete = rework ? sel.boundRework : (sel.boundStart && sel.boundEnd);
    printBtn.disabled = !complete || bindingReleasing || !!layoutSaving || (sel.labelCount === 1 && sel.printed);
    printBtn.textContent = complete ? (sel.printed ? (sel.labelCount === 1 ? 'Label queued' : 'Reprint label') : 'Confirm print') : 'Awaiting QR scans';
    const done = rework
      ? (sel.boundRework ? 1 : 0)
      : (sel.boundStart ? 1 : 0) + (sel.boundEnd ? 1 : 0);
    bindingState.textContent = sel.printed
      ? 'Sent to print queue'
      : (rework
        ? (done === 1 ? 'Ready' : '0/1 tag scanned')
        : (done === 2 ? 'Ready' : done + '/2 tags scanned'));
    if (sel.labelCount === 1) {
      if (complete) bindingState.textContent = sel.printed ? 'Bind complete' : 'Ready to confirm';
      bindingNote.textContent = sel.printed
        ? 'Check the print queue for delivery status or to retry the label.'
        : 'Scan Green Start and Red End to print one label for the full job.';
    } else if (!rework && currentLocation?.splitPartOneQty != null && !sel.printed) {
      bindingNote.textContent = 'Rescan this JTC to choose one or two labels.';
    }
    if (complete && !sel.printed) bindingNote.textContent = 'Review the QR binding. Rescan a tag to replace it, or select Confirm print.';
  } else {
    bindingState.textContent = '';
  }
  if (sel?.qrReadError) bindingNote.textContent = sel.qrReadError;

  // Rows: click a row to select it (its preview shows and its tags are what the
  // next scan binds). The SELECTED row shows the Green/Red task-list.
  const completed = jobs.filter((job) => job.printed && job.id !== selectedBindingId);
  if (!completed.length) showCompletedBindings = false;
  completedBindingsToggle.hidden = !completed.length;
  completedBindingsToggle.textContent = (showCompletedBindings ? 'Hide' : 'Show') + ' completed (' + completed.length + ')';
  completedBindingsToggle.setAttribute('aria-expanded', String(showCompletedBindings));
  completedBindingsToggle.onclick = () => {
    showCompletedBindings = !showCompletedBindings;
    renderBinding(jobs);
  };
  bindingList.replaceChildren();
  completedBindings.replaceChildren();
  completedBindings.hidden = !showCompletedBindings;
  for (const j of jobs) {
    const isSel = j.id === selectedBindingId;
    const isCompleted = j.printed && !isSel;
    if (isCompleted && !showCompletedBindings) continue;
    const li = document.createElement('li');
    li.className = 'b-item' + (isSel ? ' b-item--active' : '') + (j.parts ? ' b-item--split' : '');
    li.addEventListener('click', () => {
      selectedBindingId = j.id;
      bindingCleared = false;
      if (isCompleted) showCompletedBindings = false;
      renderBinding(jobs);
    });

    const head = document.createElement('div');
    head.className = 'b-head';
    const jtc = document.createElement(isCompleted ? 'button' : 'span');
    jtc.className = 'b-jtc';
    if (isCompleted) {
      jtc.type = 'button';
      jtc.classList.add('linkbtn');
    }
    jtc.textContent = j.paintingJtc + (j.parts ? (j.printed ? ' · both pairs queued' : '') : j.printed ? '  · sent' : (isSel ? '' : '  · waiting'));
    head.appendChild(jtc);
    if (j.sourceJtc) {
      const src = document.createElement('span');
      src.className = 'b-source';
      src.textContent = '↳ from ' + j.sourceJtc;
      head.appendChild(src);
    }

    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'b-remove';
    rm.title = 'Remove from binding queue';
    rm.textContent = '✕';
    rm.disabled = !!j.parts && !j.printed && j.parts.some((part) => part.printJobId != null);
    if (rm.disabled) rm.title = 'Finish both QR pairs before removing this job';
    rm.addEventListener('click', (e) => { e.stopPropagation(); removeBinding(j.id); });

    li.append(head, rm);

    if (j.parts && !isCompleted) {
      li.appendChild(renderSplitPairs(j, isSel, jobs));
    } else if (isSel) {
      const tasks = document.createElement('div');
      tasks.className = 'b-tasks';
      // Only the 2nd digit gates direction, so there's no fixed "expected" tag.
      // Show the actual scanned number under each pill once it's bound.
      if (rework) {
        tasks.append(taskPill('black', 'Black · Rework', j.boundRework, j.reworkQrId || ''));
      } else {
        tasks.append(
          taskPill('green', 'Green · Start', j.boundStart, String(j.startTag || '')),
          taskPill('red', 'Red · End', j.boundEnd, String(j.endTag || ''))
        );
      }
      li.insertBefore(tasks, rm);
    }
    if (isCompleted) completedBindings.prepend(li);
    else bindingList.appendChild(li);
  }
  bindingList.hidden = !bindingList.childElementCount;

  updatePairReprintButtons();
  updateOperatorGuide();
}

function taskPill(colour, text, done, hint) {
  const s = document.createElement('span');
  s.className = 'b-pill b-pill--' + colour + (done ? ' b-pill--done' : '');
  const label = document.createElement('span');
  label.textContent = (done ? '☑ ' : '☐ ') + text;
  s.appendChild(label);
  if (hint) {
    const h = document.createElement('small');
    h.className = 'b-pill-exp';
    h.textContent = hint;
    s.appendChild(h);
  }
  return s;
}

async function bindingScan(token) {
  if (bindingReleasing) { showBindingError('Wait for the confirmed label to enter the print queue.'); return; }
  if (splitEdit) { showBindingError('Apply or cancel the split before scanning QR tags.'); return; }
  if (layoutSaving) { showBindingError('Wait for the label count to save, then scan again.'); return; }
  const loc = currentLocation, epoch = locationEpoch;
  const partNumber = activeSplitPart(selectedBinding)?.number;
  if (loc?.splitPartOneQty != null && selectedBindingId == null) { showBindingError('Select the Work Order before scanning its QR tags.'); return; }
  try {
    const res = await fetch('/api/binding/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ location: loc?.id, token, id: selectedBindingId, partNumber }),
    });
    const body = await res.json().catch(() => ({}));
    if (!sameLocation(loc, epoch)) return;
    if (body.ok) { hideBindingError(); }
    else { showBindingError(body.error || 'QR tag rejected.'); }
    await refreshBinding();
  } catch (e) {
    if (sameLocation(loc, epoch)) showBindingError(e.message);
  }
  if (sameLocation(loc, epoch)) input.focus({ preventScroll: true });
}

async function bindingReleasePrint() {
  if (!selectedBinding || printBtn.disabled || bindingReleasing || splitEdit || layoutSaving) return;
  bindingReleasing = true;
  printBtn.disabled = true;
  syncSplitEditor(selectedBinding);
  const loc = currentLocation, epoch = locationEpoch, bindingId = selectedBindingId;
  const part = activeSplitPart(selectedBinding);
  const partNumber = part?.number;
  const tags = part || selectedBinding;
  bindingList.querySelectorAll('[data-choose-pair]').forEach((button) => { button.disabled = true; });
  const expected = bindingModeFor(loc) === 'rework'
    ? { reworkQrId: tags.reworkQrId }
    : { startTag: tags.startTag, endTag: tags.endTag };
  updateOperatorGuide();
  try {
    const res = await fetch('/api/binding/print', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ location: loc?.id, id: bindingId, partNumber, expected }),
    });
    const body = await res.json().catch(() => ({}));
    if (!sameLocation(loc, epoch)) { refreshQueue(); return; }
    if (!body.ok) {
      showBindingError(body.error || 'Could not release the label.');
      return;
    }
    hideBindingError();
    setStatus(body.partNumber ? 'Pair ' + body.partNumber + ' of 2 sent to the print queue.' : 'QR bound — Work Order label sent to the print queue.');
    bindingReadVersion++;
    renderBinding(body.jobs || []);
    refreshQueue();
  } catch (e) {
    if (sameLocation(loc, epoch)) showBindingError(e.message);
  } finally {
    bindingReleasing = false;
    syncSplitEditor(selectedBinding);
    updateOperatorGuide();
    if (sameLocation(loc, epoch)) await refreshBinding();
  }
}

async function removeBinding(id) {
  const loc = currentLocation, epoch = locationEpoch;
  try {
    const response = await fetch('/api/binding/remove', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, location: loc?.id }),
    });
    const r = await response.json();
    if (!sameLocation(loc, epoch)) return;
    if (!response.ok) throw new Error(r.error || 'Could not remove binding.');
    bindingReadVersion++;
    renderBinding(r.jobs || []);
  } catch (e) {
    if (sameLocation(loc, epoch)) showBindingError(e.message);
  }
}

let bindingErrorTimer = null;
function showBindingError(msg) {
  clearTimeout(bindingErrorTimer);
 bindingError.hidden = false;
 bindingError.textContent = msg;
  bindingErrorTimer = setTimeout(hideBindingError, 5000);
}
function hideBindingError() {
  clearTimeout(bindingErrorTimer);
  bindingErrorTimer = null;
 bindingError.hidden = true;
  bindingError.textContent = '';
}

let manualJobQueued = false;
let stageKey = '';
let stageTarget = null;
let stageScrollTimer;
let scrollReturnAt = 0;
const scrollReturnDelay = 4000;

function setPreviewExpanded(expanded) {
  label.classList.toggle('operator-preview--expanded', expanded);
  previewSize.textContent = expanded ? 'Compact' : 'Enlarge';
}

previewSize.addEventListener('click', () => {
  const expanded = label.classList.contains('operator-preview--expanded');
  setPreviewExpanded(!expanded);
  scheduleStageScroll(true);
});

showOperatorPreview.addEventListener('click', () => {
  setPreviewExpanded(true);
  window.scrollBy({ top: label.getBoundingClientRect().top - 12, behavior: 'instant' });
  previewSize.focus({ preventScroll: true });
  scheduleStageScroll();
});

function updateOperatorGuide() {
  if (!currentLocation) return;
  const mode = bindingModeFor();
  const job = mode && selectedBinding;
  const split = job ? !!job.parts : mode === 'normal' && currentLocation.splitPartOneQty != null;
  const steps = mode === 'rework' ? ['Scan JTC', 'Bind Black QR']
    : mode === 'normal' ? ['Scan JTC', ...(split ? ['Bind Pair 1', 'Bind Pair 2'] : ['Bind Green + Red'])]
    : ['Select JTC', 'Print label'];
  steps.push('Queued');

  let index = 0;
  let target = input;
  let instruction = mode ? 'Scan or select a JTC to begin.' : 'Scan a JTC or select one to preview.';
  if (job?.printed || (!mode && manualJobQueued)) {
    index = split ? 0 : steps.length - 1;
    instruction = 'Label' + (split ? 's' : '') + ' queued. Scan or select the next JTC.';
  } else if (job?.splitNeedsRefresh) {
    instruction = 'Rescan the JTC to load its job quantity.';
  } else if (job) {
    const part = activeSplitPart(job);
    index = part?.number || 1;
    target = bindingList.querySelector(split ? '.b-pair--current' : '.b-item--active') || bindingPanel;
    if (mode === 'rework') {
      instruction = job.boundRework ? 'Black Rework QR bound. Review and confirm print.' : 'Scan Black Rework QR.';
    } else {
      const start = part ? part.startTag : job.boundStart;
      const end = part ? part.endTag : job.boundEnd;
      const next = start && end ? 'Both tags bound. Review and confirm print.'
        : start ? 'Scan Red End.' : end ? 'Scan Green Start.' : 'Scan Green Start and Red End.';
      instruction = part ? splitPartTitle(part) + ' · ' + next : next;
    }
    const bound = mode === 'rework' ? job.boundRework
      : part ? part.startTag && part.endTag : job.boundStart && job.boundEnd;
    if (bindingReleasing && bound) instruction = 'Sending the label to the print queue…';
    if (bound && !printBtn.disabled) target = printBtn;
  } else if (!mode && currentJtc) {
    index = 1;
    target = printBtn;
    instruction = 'Review the preview and press Print label.';
  }

  if (stageTarget !== target) {
    stageTarget?.classList.remove('operator-current');
    stageTarget = target;
    // Keep the pulse in phase when polling replaces the active QR card.
    stageTarget.style.setProperty('--outline-pulse-delay', '-' + (performance.now() % 2200) + 'ms');
  }
  stageTarget.classList.add('operator-current');
  const pairProgress = job?.parts?.map((part) => part.printJobId != null);
  const key = JSON.stringify([locationEpoch, job?.id, currentJtc, steps, index, instruction, target.id, pairProgress]);
  if (stageKey === key) return;
  stageKey = key;
  operatorGuide.hidden = false;
  operatorSteps.replaceChildren(...steps.map((step, position) => {
    const item = document.createElement('li');
    const number = document.createElement('span');
    number.className = 'operator-step__number';
    number.setAttribute('aria-hidden', 'true');
    number.textContent = String(position + 1);
    const name = document.createElement('span');
    name.textContent = step;
    item.append(number, name);
    if (position === index) {
      item.setAttribute('aria-current', 'step');
      item.style.setProperty('--outline-pulse-delay', '-' + (performance.now() % 2200) + 'ms');
    }
    const done = pairProgress && (position === 1 || position === 2)
      ? pairProgress[position - 1] : position < index;
    if (done) item.className = 'operator-step--done';
    return item;
  }));
  operatorInstruction.textContent = instruction;
  scheduleStageScroll();
}

function scheduleStageScroll(manual = false) {
  if (manual === true) scrollReturnAt = Date.now() + scrollReturnDelay;
  clearTimeout(stageScrollTimer);
  stageScrollTimer = setTimeout(updateStageScroll, 0);
}

function updateStageScroll() {
  const inset = 12;
  const expanded = label.classList.contains('operator-preview--expanded');
  const preview = label.hidden || expanded ? null : label.getBoundingClientRect();
  showOperatorPreview.hidden = !preview || (preview.top >= 0 && preview.bottom <= window.innerHeight);
  scrollCountdown.hidden = true;
  if (document.hidden || !stageTarget?.isConnected || splitEdit || layoutSaving || reprintsInFlight.size
    || !jtcPicker.hidden || expanded || (document.activeElement === input && input.value.trim())) return;

  const stage = stageTarget.getBoundingClientRect();
  let top = stage.top;
  let bottom = stage.bottom;
  let viewportBottom = window.innerHeight - inset;
  if (preview && stageTarget !== input) {
    const combinedTop = Math.min(preview.top, top);
    const combinedBottom = Math.max(preview.bottom, bottom);
    if (combinedBottom - combinedTop <= viewportBottom - inset) {
      top = combinedTop;
      bottom = combinedBottom;
    } else {
      viewportBottom -= 36; // Leave room for the preview shortcut on short screens.
    }
  }
  const offset = top < inset || bottom - top > viewportBottom - inset
    ? top - inset : Math.max(0, bottom - viewportBottom);
  const scroller = document.scrollingElement;
  const nextTop = Math.max(0, Math.min(scroller.scrollTop + offset, scroller.scrollHeight - scroller.clientHeight));
  if (Math.abs(nextTop - scroller.scrollTop) < 1) return;

  const remaining = scrollReturnAt - Date.now();
  if (remaining <= 0) {
    window.scrollTo({ top: nextTop, behavior: 'instant' });
    return;
  }
  const seconds = Math.ceil(remaining / 1000);
  scrollCountdown.textContent = 'Auto-scroll in ' + seconds + 's';
  scrollCountdown.hidden = false;
  stageScrollTimer = setTimeout(updateStageScroll, remaining - (seconds - 1) * 1000);
}

window.addEventListener('scroll', () => scheduleStageScroll(true), { passive: true });
window.addEventListener('resize', () => scheduleStageScroll());
const previewResizeObserver = new ResizeObserver(() => scheduleStageScroll());
previewResizeObserver.observe(label);
document.addEventListener('pointerdown', () => scheduleStageScroll(true));
document.addEventListener('focusout', () => scheduleStageScroll(true));
document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleStageScroll(true); });

refreshBinding();
setInterval(refreshBinding, 2000);
