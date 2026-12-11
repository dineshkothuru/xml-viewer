// Runs one SQL query on a read-only connection, in its own thread so the server can
// stop it when it runs too long. mode "rows": the first `limit` rows for the page;
// mode "xlsx": every row (up to `limit`) written to an Excel workbook.
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { X, run, norm } from './lib.mjs';

const { dbPath, sql, limit, mode, name } = workerData;
try {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.function('xnorm', { deterministic: true }, (v) => norm(v));
  const t0 = Date.now();
  const st = db.prepare(sql);
  st.setReturnArrays(true);
  const meta = st.columns().map((c) => ({ name: c.name, column: c.column, table: c.table }));
  const cols = meta.map((c) => c.name);
  const rows = [];
  let truncated = false;
  for (const r of st.iterate()) {
    if (rows.length >= limit) { truncated = true; break; }
    rows.push(r);
  }
  const ms = Date.now() - t0;
  if (mode === 'xlsx') {
    const cell = (v) => (v === null || v === undefined ? '' : typeof v === 'bigint' ? String(v) : v instanceof Uint8Array ? '[binary]' : String(v));
    const g = X.xlsxGen([{ name: name || 'Query', cols, count: rows.length, row: (i) => rows[i].map(cell) }]);
    const r = run(g);
    const parts = await X.zipAsync(r.files);
    parentPort.postMessage({ type: 'xlsx', parts, rows: rows.length, truncated }, parts.map((p) => p.buffer).filter((b, i, a) => a.indexOf(b) === i));
  } else {
    const safe = rows.map((r) => r.map((v) => (typeof v === 'bigint' ? String(v) : v instanceof Uint8Array ? '[binary ' + v.length + ' bytes]' : v)));
    parentPort.postMessage({ type: 'rows', cols, meta, rows: safe, truncated, ms });
  }
  db.close();
} catch (e) {
  parentPort.postMessage({ type: 'error', message: e.message });
}
