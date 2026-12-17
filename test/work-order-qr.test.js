'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
let pg;
try { pg = require('pg'); } catch (_) {}

test('database QR corrections update the pair display, waiting labels, and archived reprints', { skip: !pg }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'work-order-qr-'));
  process.env.FG_UI_DATA_DIR = dir;
  process.env.QRPG_DATABASE = 'test-db';
  process.env.QRPG_USER = 'test-user';
  const originalPool = pg.Pool;
  const links = [];
  pg.Pool = class {
    async connect() { return this; }
    release() {}
    async end() {}
    async query(sql, args) {
      if (/^(BEGIN|COMMIT|ROLLBACK|SELECT pg_advisory_xact_lock)/.test(sql)) return { rows: [] };
      if (sql.startsWith('INSERT')) {
        const [jobId, startTag, endTag, number] = args;
        const id = links.length + 1;
        links.push({ id, jobId, number, startTag, endTag });
        return { rows: [{ id }] };
      }
      const [jobId, number, linkId] = args;
      const matches = links.filter((row) => row.jobId === jobId).reverse();
      if (sql.startsWith('SELECT DISTINCT ON')) {
        const latest = new Map();
        for (const row of matches) if (!latest.has(row.number)) latest.set(row.number, row);
        return { rows: [...latest.values()].map((row) => ({ ...row })) };
      }
      assert.match(sql, /pair_number IS NOT DISTINCT FROM/);
      return { rows: matches.filter((row) => row.number === number && (linkId == null || row.id === linkId))
        .slice(0, 1).map((row) => ({ ...row })) };
    }
  };

  const qrLink = require('../server/qrLink');
  const { PrintQueue } = require('../server/queueManager');
  const { mapRecordToFields } = require('../server/label/mapRecord');
  const target = { resolved: true, printerId: 'test-printer', printerName: 'Test printer' };
  const loc = { id: 'paint', templateId: '1', splitPartOneQty: 25, printerId: target.printerId };
  const db = { getOne: async (jtcNo) => ({ jtcNo, reqQty: 46, barcodeId: jtcNo === 'job-a' ? 101 : 102 }) };
  const sent = [];
  const agent = {
    keyFor: () => target.printerId,
    resolveTarget: async () => target,
    validateTarget: async () => {},
    printerStatus: async () => ({ connected: true }),
    printLabel: async (payload) => { sent.push(JSON.parse(payload)); return { jobId: sent.length }; },
    jobStatus: async () => ({ status: 'SUCCESS' }),
  };
  const queue = new PrintQueue({
    file: path.join(dir, 'print-jobs.json'),
    agent, locations: { get: () => loc }, db, qrLink, mapRecordToFields,
    getTemplate: async () => ({}),
    renderTspl: (_template, fields, opts) => JSON.stringify({
      start: fields.remarksLine1, end: fields.remarksLine2, part: opts.splitPart,
    }),
    gapMs: 0,
  });
  const dbPath = require.resolve('../server/db');
  const queuePath = require.resolve('../server/printQueue');
  require.cache[dbPath] = { exports: db };
  require.cache[queuePath] = { exports: queue };
  t.after(async () => {
    queue.stop();
    await qrLink.close();
    pg.Pool = originalPool;
    delete require.cache[dbPath];
    delete require.cache[queuePath];
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const binding = require('../server/bindingQueue');
  const waitFor = async (id) => {
    for (let i = 0; i < 200; i++) {
      if (queue.list().jobs.some((job) => job.id === id && job.status === 'done')) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.fail('Expected the label to be sent');
  };

  const { id } = binding.add('job-a', loc.id, null, 'normal', loc, 46);
  assert.equal((await binding.scan(loc.id, '2109', id, 'normal', 1)).ok, true);
  assert.equal((await binding.scan(loc.id, '3203', id, 'normal', 1)).ok, true);
  const first = await binding.releasePrint(loc.id, id, 'normal', 1);
  assert.equal(first.ok, true);
  await waitFor(first.id);
  assert.equal(sent[0].end, 'End QR: 3203');

  links[0].endTag = 2209;
  assert.equal((await binding.listWithQrTags(loc.id, id))[0].parts[0].endTag, 2209);
  assert.equal((await binding.previewQrTags(loc.id, id, 1, 101)).endTag, 2209);
  const duplicate = await binding.scan(loc.id, '2209', id, 'normal', 2);
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.error, /Red End QR 2209 is already used on Pair 1 of this job/);

  queue.pause(target.printerId);
  assert.equal((await binding.scan(loc.id, '2113', id, 'normal', 2)).ok, true);
  assert.equal((await binding.scan(loc.id, '3203', id, 'normal', 2)).ok, true);
  const second = await binding.releasePrint(loc.id, id, 'normal', 2);
  assert.equal(second.ok, true);
  links[1].endTag = 2210;
  queue.resume(target.printerId);
  await waitFor(second.id);
  assert.deepEqual(sent[1], { start: 'Start QR: 2113', end: 'End QR: 2210', part: { number: 2, qty: 23 } });

  queue.clearFinished(target.printerId);
  // Older archived labels predate saved QR row and barcode IDs.
  delete queue.archivedReprints[first.id].qrLinkId;
  delete queue.archivedReprints[first.id].qrBarcodeId;
  queue.reprint(first.id);
  const [copy] = queue.list().jobs;
  await waitFor(copy.id);
  assert.deepEqual(sent[2], { start: 'Start QR: 2109', end: 'End QR: 2209', part: { number: 1, qty: 23 } });

  const secondJob = binding.add('job-b', loc.id, null, 'normal', loc, 46);
  assert.equal((await binding.scan(loc.id, '2109', secondJob.id, 'normal', 2)).ok, true);
  assert.equal((await binding.scan(loc.id, '2209', secondJob.id, 'normal', 2)).ok, true);
  assert.equal((await binding.scan(loc.id, '2113', secondJob.id, 'normal', 1)).ok, true);
  assert.equal((await binding.scan(loc.id, '2210', secondJob.id, 'normal', 1)).ok, true);
  const confirmingSecond = binding.releasePrint(loc.id, secondJob.id, 'normal', 2);
  const blocked = await binding.releasePrint(loc.id, secondJob.id, 'normal', 1);
  assert.match(blocked.error, /Wait for the other label/);
  const confirmedSecond = await confirmingSecond;
  assert.equal(confirmedSecond.ok, true);
  await waitFor(confirmedSecond.id);
  assert.equal(binding.list(loc.id).find((job) => job.id === secondJob.id).currentPart, 1);
  const confirmedFirst = await binding.releasePrint(loc.id, secondJob.id, 'normal', 1);
  assert.equal(confirmedFirst.ok, true);
  await waitFor(confirmedFirst.id);
  assert.deepEqual(links.filter((link) => link.jobId === 102).map((link) => link.number), [2, 1]);
  assert.deepEqual(sent.slice(-2).map(({ part }) => part.number), [2, 1]);
});
