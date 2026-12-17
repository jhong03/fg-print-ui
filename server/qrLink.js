/*
 * QR ↔ JTC binding log (PostgreSQL).
 *
 * The job/record data lives in SQL Server (DB_CLIENT=mssql), but the QR-binding
 * result is written to a SEPARATE PostgreSQL table `public.qr_jtc_link`:
 *
 *   id            -- PK (DB-generated identity; the app does NOT send it)
 *   jtc_barcodeId -- the printed painting JTC's Job.Id (the *j<id> barcode value)
 *   qr_start      -- the Green/Start tag scanned, as an int (e.g. 2101)
 *   qr_end        -- the Red/End tag scanned,   as an int (e.g. 2201)
 *   pair_number   -- 1 or 2 for split WO labels, NULL for regular binding
 *
 * This is its OWN connection (separate pool from the read DB), configured with
 * QRPG_* env vars, falling back to the PG_* vars if those are unset. It is
 * Legacy bindings are logged best-effort. Work Order bindings use this database
 * for saved QR values whenever it is configured.
 */

let pool = null;
let disabled = false;
const { fail } = require('./localStore');

function env(name, fallback) {
  return process.env['QRPG_' + name] || process.env['PG_' + name] || fallback;
}

function getPool() {
  if (pool) return pool;
  let pg;
  try {
    pg = require('pg');
  } catch (_) {
    throw new Error("The 'pg' package is not installed. Run:  npm i pg");
  }
  pool = new pg.Pool({
    host: env('HOST', 'localhost'),
    port: Number(env('PORT', 5432)),
    database: env('DATABASE'),
    user: env('USER'),
    password: env('PASSWORD'),
    ssl: String(env('SSL', '')).toLowerCase() === 'true' ? { rejectUnauthorized: false } : false,
  });
  return pool;
}

function configured() {
  return !!(env('DATABASE') && env('USER'));
}

const qrColumns = 'id, pair_number AS "number", qr_start AS "startTag", qr_end AS "endTag"';

function duplicateQr(parts, number, tags) {
  for (const [field, name] of [['startTag', 'Green Start'], ['endTag', 'Red End']]) {
    const tag = tags[field];
    if (!tag) continue;
    const other = parts.find((part) => part.number !== number && [part.startTag, part.endTag].includes(tag));
    if (other) {
      return { field, error: `${name} QR ${String(tag).padStart(4, '0')} is already used on Pair ${other.number} of this job. Scan a different ${name} QR for Pair ${number}.` };
    }
  }
  return null;
}

async function readWorkOrder(jtcBarcodeId, pairNumber, linkId) {
  if (!configured()) return null;
  let rows;
  try {
    ({ rows } = await getPool().query(
      `SELECT ${qrColumns} FROM public.qr_jtc_link
       WHERE "jtc_barcodeId" = $1 AND pair_number IS NOT DISTINCT FROM $2::smallint
         AND ($3::bigint IS NULL OR id = $3)
       ORDER BY id DESC LIMIT 1`, [jtcBarcodeId, pairNumber ?? null, linkId ?? null],
    ));
  } catch (err) {
    console.error('[qrLink] read failed:', err.message);
    throw fail('Could not read the saved QR numbers from the database. Try again.', 503);
  }
  const row = rows[0];
  if (!row && !linkId) return null;
  if (!row || !Number.isInteger(row.startTag) || !Number.isInteger(row.endTag)
    || !/^\d1\d{2}$/.test(String(row.startTag).padStart(4, '0'))
    || !/^\d2\d{2}$/.test(String(row.endTag).padStart(4, '0'))) {
    throw fail('The saved QR binding is missing or invalid. Check its database record before printing.', 409);
  }
  return row;
}

async function saveWorkOrder(jtcBarcodeId, pairNumber, tags) {
  if (!configured()) return { id: null };
  let client;
  try {
    client = await getPool().connect();
    await client.query('BEGIN');
    // Serialize saves for this job, including concurrent scans on different terminals.
    await client.query('SELECT pg_advisory_xact_lock(4179, $1::integer)', [jtcBarcodeId]);
    const { rows } = await client.query(
      `SELECT DISTINCT ON (pair_number) ${qrColumns} FROM public.qr_jtc_link
       WHERE "jtc_barcodeId" = $1 ORDER BY pair_number, id DESC`, [jtcBarcodeId],
    );
    const duplicate = pairNumber == null ? null : duplicateQr(rows.filter((part) => part.number != null), pairNumber, tags);
    if (duplicate) {
      await client.query('ROLLBACK');
      return { duplicate };
    }
    const same = rows.find((row) => row.number === (pairNumber ?? null)
      && row.startTag === tags.startTag && row.endTag === tags.endTag);
    const saved = same || (await client.query(
      'INSERT INTO public.qr_jtc_link ("jtc_barcodeId", qr_start, qr_end, pair_number) VALUES ($1, $2, $3, $4) RETURNING id',
      [jtcBarcodeId, tags.startTag, tags.endTag, pairNumber ?? null],
    )).rows[0];
    await client.query('COMMIT');
    return { id: saved.id };
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('[qrLink] Work Order save failed:', err.message);
    throw fail('Could not save the QR binding to the database. Check the connection and try again.', 503);
  } finally {
    client?.release();
  }
}

// Insert one binding row. Returns { ok, id? } / { ok:false, error }. Never throws.
async function record({ jtcBarcodeId, qrStart, qrEnd, pairNumber }) {
  if (disabled) return { ok: false, error: 'qrLink disabled (missing config)' };
  if (!env('DATABASE') || !env('USER')) {
    disabled = true; // no PG config -> stop trying, log once
    console.warn('[qrLink] no QRPG_*/PG_* config — QR bindings will NOT be logged to Postgres');
    return { ok: false, error: 'no config' };
  }
  try {
    const values = [jtcBarcodeId, qrStart, qrEnd];
    // Regular bindings still work on installations that have not migrated yet.
    const { rows } = pairNumber == null
      ? await getPool().query('INSERT INTO public.qr_jtc_link ("jtc_barcodeId", qr_start, qr_end) VALUES ($1, $2, $3) RETURNING id', values)
      : await getPool().query('INSERT INTO public.qr_jtc_link ("jtc_barcodeId", qr_start, qr_end, pair_number) VALUES ($1, $2, $3, $4) RETURNING id', [...values, pairNumber]);
    return { ok: true, id: rows[0]?.id };
  } catch (err) {
    console.error('[qrLink] insert failed:', err.message);
    return { ok: false, error: err.message };
  }
}

async function close() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

module.exports = { record, close, configured, duplicateQr, readWorkOrder, saveWorkOrder };
