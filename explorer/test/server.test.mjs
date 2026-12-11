// Starts the explorer server on a spare port with its own data folder, loads a synthetic
// folder of linked files through the API, and walks the drill-down a person would take.
// Run: node explorer/test/server.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { makeLinked } from './make-linked.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xml-explorer-srv-'));
const folder = path.join(dir, 'linked');
makeLinked(folder);
const PORT = 3098, base = `http://127.0.0.1:${PORT}`;
const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(here, '..', 'server.mjs')], { env: { ...process.env, PORT: String(PORT), XE_DATA: path.join(dir, 'data') }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; srv.stdout.on('data', (d) => { log += d; }); srv.stderr.on('data', (d) => { log += d; });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const ok = (name) => { passed++; console.log('ok  ' + name); };
async function get(p) { const r = await fetch(base + p); const j = await r.json(); if (!r.ok) throw new Error(p + ': ' + j.error); return j; }
async function post(p, b) { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }); const j = await r.json(); if (!r.ok) throw new Error(p + ': ' + j.error); return j; }
function unzip(buf) {
  const files = {}; let off = 0;
  while (buf.readUInt32LE(off) === 0x04034b50) {
    const cs = buf.readUInt32LE(off + 18), nl = buf.readUInt16LE(off + 26);
    files[buf.toString('utf8', off + 30, off + 30 + nl)] = inflateRawSync(buf.subarray(off + 30 + nl, off + 30 + nl + cs)).toString('utf8');
    off += 30 + nl + cs;
  }
  return files;
}

try {
  for (let i = 0; i < 50 && !log.includes('running'); i++) await wait(100);
  assert.ok(log.includes('running'), log);

  // other sites cannot use it
  const bad = await fetch(base + '/api/state', { headers: { Origin: 'https://evil.example' } });
  assert.equal(bad.status, 403);
  ok('refuses requests from other sites');

  await assert.rejects(post('/api/load', { folder: path.join(dir, 'nope') }), /does not exist/);
  const t0 = Date.now();
  await post('/api/load', { folder });
  let st;
  for (let i = 0; i < 300; i++) { st = await get('/api/state'); if (!st.load.running) break; await wait(200); }
  assert.ok(st.tables, JSON.stringify(st.load));
  console.log(`   loaded in ${((Date.now() - t0) / 1000).toFixed(1)} s: ${st.tables.length} tables, ${st.links.filter((l) => l.status === 'active').length} links`);
  ok('loads a folder in the background');

  // list with search and sort
  let r = await get('/api/rows?t=invoices__Invoice&limit=5');
  assert.equal(r.total, 3000);
  r = await get('/api/rows?t=invoices__Invoice&q=osaka&limit=5');
  assert.ok(r.total > 300 && r.total < 900);
  r = await get('/api/rows?t=invoices__Invoice&sort=Amount&dir=desc&limit=3');
  const amt = st.tables.find((t) => t.name === 'invoices__Invoice').cols.findIndex((c) => c.col === 'Amount') + 2;
  assert.ok(+r.rows[0][amt] >= +r.rows[1][amt] && +r.rows[1][amt] >= +r.rows[2][amt], 'numeric sort');
  ok('lists, searches and sorts rows');

  // drill: invoice -> its lines -> a line's taxes; and the links to other files
  const inv = await get('/api/record?t=invoices__Invoice&id=1');
  assert.equal(inv.label, 'INV-1000');
  const lines = inv.children.find((c) => c.table === 'invoices__Line');
  assert.ok(lines.total >= 1);
  const line = await get('/api/record?t=invoices__Line&id=' + lines.rows[0].id);
  assert.deepEqual(line.ancestors.map((a) => a.label), ['invoices.xml', 'INV-1000']);
  assert.ok(line.children.find((c) => c.table === 'invoices__Tax').total >= 1);
  const contract = inv.outgoing.find((o) => o.table === 'contracts__Contract');
  assert.equal(contract.total, 1);
  assert.equal(contract.value, inv.fields.find((f) => f.key === '@ContractRef').value);
  assert.ok(inv.fields.find((f) => f.key === '@ContractRef').link);
  const payments = (await get('/api/record?t=invoices__Invoice&id=2')).incoming;
  const c = await get('/api/record?t=contracts__Contract&id=' + contract.rows[0].id);
  const back = c.incoming.find((o) => o.table === 'invoices__Invoice');
  assert.ok(back && back.total >= 1, 'contract shows the invoices that point at it');
  ok('record drill-down: children at every depth, links both ways');

  // two lookups that find the same record show it once; back the other way, one list
  const b1 = await get('/api/record?t=budgets__Budget&id=1');
  const toContract = b1.outgoing.filter((o) => o.table === 'contracts__Contract');
  assert.equal(toContract.length, 1, 'one Contract box, not two');
  assert.deepEqual(toContract[0].vias.map((v) => v.via).sort(), ['@ContractId', '@CtNumber']);
  const c1 = await get('/api/record?t=contracts__Contract&id=' + toContract[0].rows[0].id);
  const fromBudgets = c1.incoming.filter((o) => o.table === 'budgets__Budget');
  assert.equal(fromBudgets.length, 1, 'one Budget list, not two');
  assert.equal(fromBudgets[0].vias.length, 2);
  const cId = b1.fields.find((f) => f.key === '@ContractId').value, cNo = b1.fields.find((f) => f.key === '@CtNumber').value;
  r = await get(`/api/rows?t=budgets__Budget&col=ContractId&val=${encodeURIComponent(cId)}&norm=0&col=CtNumber&val=${encodeURIComponent(cNo)}&norm=0`);
  assert.equal(r.total, fromBudgets[0].total, 'the list opened from it shows the same budgets');
  // two lookups that find different records stay two boxes
  const p10 = await get('/api/record?t=payments__Payment&id=10');
  assert.equal(p10.outgoing.filter((o) => o.table === 'invoices__Invoice').length, 2);
  ok('two lookups to the same record show it once');

  // the suggested budget link: accept it, then budgets show their invoices
  const sug = st.links.find((l) => l.status === 'suggested' && l.to_tbl === 'budgets__Budget');
  assert.ok(sug);
  let before = await get('/api/record?t=budgets__Budget&id=1');
  assert.equal(before.incoming.length, 0);
  await post('/api/links', { op: 'activate', id: sug.id });
  const bud = await get('/api/record?t=budgets__Budget&id=1');
  const binv = bud.incoming.find((o) => o.table === 'invoices__Invoice');
  assert.ok(binv && binv.total > 20, 'budget cc000 is used by many invoices (normalised match)');
  r = await get(`/api/rows?t=invoices__Invoice&col=${binv.vias[0].col}&val=${encodeURIComponent(binv.vias[0].value)}&norm=1&limit=500`);
  assert.equal(r.total, binv.total);
  ok('accepting a suggested link works, with normalised matching');

  // manual link, and remove
  const add = await post('/api/links', { op: 'add', from_tbl: 'payments__Payment', from_col: 'Method', to_tbl: 'contracts__Contract', to_col: 'Id' });
  const mine = add.links.find((l) => l.origin === 'user');
  assert.ok(mine && mine.matched === 0 && mine.status === 'active');
  await post('/api/links', { op: 'reject', id: mine.id });
  ok('links can be added and removed by hand');

  // reload keeps the decisions
  await post('/api/load', { folder, rebuild: true });
  for (let i = 0; i < 300; i++) { st = await get('/api/state'); if (!st.load.running) break; await wait(200); }
  assert.equal(st.links.find((l) => l.to_tbl === 'budgets__Budget').status, 'active');
  assert.equal(st.links.find((l) => l.origin === 'user').status, 'rejected');
  ok('rebuilding keeps your link decisions');

  // search across every file
  const s = await get('/api/search?q=INV-1005');
  assert.deepEqual(s.groups.map((g) => g.table).sort(), ['invoices__Invoice', 'payments__Payment'].filter((t) => s.groups.some((g) => g.table === t)).sort());
  assert.equal(s.groups.find((g) => g.table === 'invoices__Invoice').rows[0].label, 'INV-1005');
  ok('search across all files');

  // XML of a record
  const x = await get('/api/xml?t=invoices__Invoice&id=1');
  assert.ok(x.xml.startsWith('<Invoice RowId="1" InvoiceNo="INV-1000"'));
  ok('shows the XML of a record');

  // Excel: a child list with its parents' columns, and a record bundle
  let res = await fetch(base + '/api/export?t=invoices__Tax&q=sgst');
  assert.equal(res.status, 200);
  let files = unzip(Buffer.from(await res.arrayBuffer()));
  let sheet = files['xl/worksheets/sheet1.xml'];
  if (process.env.DEBUG_SHEET) console.log(sheet.slice(0, 1500));
  assert.ok(sheet.includes('Invoice › @InvoiceNo') && sheet.includes('Line › Sku') && sheet.includes('SGST'));
  assert.ok(!sheet.includes('>CGST<'), 'only the searched rows');
  res = await fetch(base + '/api/export-record?t=invoices__Invoice&id=1');
  files = unzip(Buffer.from(await res.arrayBuffer()));
  const wb = files['xl/workbook.xml'];
  const names = [...wb.matchAll(/name="([^"]+)"/g)].map((m) => m[1]);
  console.log('   record workbook sheets:', names.join(' | '));
  assert.ok(names.length >= 3 && names.some((n) => /^Line/.test(n)) && names.some((n) => /Contract/.test(n)));
  ok('exports lists and records to Excel');

  // everything: one workbook with a sheet per table, rows joined by ids
  res = await fetch(base + '/api/export-all-xlsx');
  assert.equal(res.status, 200);
  files = unzip(Buffer.from(await res.arrayBuffer()));
  const sheetNames = [...files['xl/workbook.xml'].matchAll(/name="([^"]+)"/g)].map((m) => m[1]);
  console.log('   all-tables workbook sheets:', sheetNames.join(' | '));
  for (const n of ['Contents', 'Links', 'Invoice', 'Line', 'Tax', 'Discount', 'Payment', 'Contract', 'Term', 'Budget', 'invoices details']) assert.ok(sheetNames.includes(n), 'sheet ' + n);
  const lineSheet = files['xl/worksheets/sheet' + (sheetNames.indexOf('Line') + 1) + '.xml'];
  assert.ok(lineSheet.includes('>Line id<') && lineSheet.includes('>Invoice id<') && lineSheet.includes('>Invoice › @InvoiceNo<'));
  assert.ok(lineSheet.includes('INV-1000'));
  const rowsIn = (x) => (x.match(/<row /g) || []).length - 1;
  assert.equal(rowsIn(lineSheet), st.tables.find((t) => t.name === 'invoices__Line').rows);
  ok('exports every table to one workbook');

  // everything: all files in one XML that parses cleanly and holds every element
  res = await fetch(base + '/api/export-all-xml');
  assert.equal(res.status, 200);
  const all = await res.text();
  assert.ok(all.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<Folder '));
  const { X, run } = await import('../lib.mjs');
  const doc = run(X.parseGen(all));
  assert.equal(doc.warnCount, 0);
  let elements = 0;
  for (const f of ['budgets.xml', 'contracts.xml', 'invoices.xml', 'payments.xml']) elements += run(X.parseGen(fs.readFileSync(path.join(folder, f), 'utf8'))).elTotal;
  assert.equal(doc.elTotal, elements + 1 + 4, 'every element plus <Folder> and four <File>');
  assert.equal(doc.xpath('/Folder/File').length, 4);
  ok('exports all files as one XML');

  // the full XML of a record, for Copy and Download
  const full = await get('/api/xml?t=invoices__Invoice&id=1&full=1');
  assert.ok(full.xml.includes('</Invoice>') && !full.truncated);
  ok('full record XML for copy and download');

  // SQL queries: read-only, and results open records
  let q = await post('/api/query', { sql: `SELECT * FROM invoices__Invoice WHERE CAST("Amount" AS REAL) > 99000` });
  const noCol = q.cols.findIndex((c) => c.label === '@InvoiceNo');
  assert.ok(noCol >= 0 && q.cols[noCol].link && q.cols[noCol].link.table === 'invoices__Invoice', 'InvoiceNo opens its invoice');
  assert.ok(q.cols.find((c) => c.name === '_parent').hidden && q.cols.find((c) => c.name === '_text').hidden, 'internal columns hidden');
  assert.ok(q.rows.length > 5 && q.rows.length < 100);
  const found = await get(`/api/find?t=invoices__Invoice&by=col&col=InvoiceNo&val=${encodeURIComponent(q.rows[0][noCol])}`);
  const rec = await get(`/api/record?t=invoices__Invoice&id=${found.id}`);
  assert.equal(rec.label, q.rows[0][noCol]);
  q = await post('/api/query', { sql: `-- payments by method\nSELECT p."Method", COUNT(*) AS payments FROM payments__Payment p GROUP BY 1 ORDER BY 2 DESC;` });
  assert.deepEqual(q.cols.map((c) => c.label), ['Method', 'payments']);
  assert.equal(q.rows.reduce((a, r) => a + r[1], 0), st.tables.find((t) => t.name === 'payments__Payment').rows);
  q = await post('/api/query', { sql: `SELECT p."InvoiceRef", p."PaidOn", i."Amount" FROM payments__Payment p JOIN invoices__Invoice i ON i."InvoiceNo" = p."InvoiceRef" LIMIT 5` });
  assert.equal(q.cols[0].link.table, 'invoices__Invoice', 'a lookup column opens the record it points at');
  assert.equal(q.cols[0].link.by, 'link');
  const viaLink = await get(`/api/find?t=invoices__Invoice&by=link&link=${q.cols[0].link.link}&val=${encodeURIComponent(q.rows[0][0])}`);
  assert.ok(viaLink.id > 0);
  for (const bad of ['DELETE FROM invoices__Invoice', 'SELECT 1; DELETE FROM invoices__Invoice', "ATTACH 'x.db' AS x", 'UPDATE invoices__Invoice SET "Amount" = 0', 'PRAGMA writable_schema = 1'])
    await assert.rejects(post('/api/query', { sql: bad }), /SELECT|one query|not allowed/, bad);
  await assert.rejects(post('/api/query', { sql: 'SELECT * FROM nope' }), /no such table/);
  q = await post('/api/query', { sql: "SELECT ';' AS semi, 'a--b' AS dash" });
  assert.deepEqual(q.rows[0], [';', 'a--b']);
  ok('SQL queries: read-only, readable headings, results open records');

  res = await fetch(base + '/api/query-export', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sql: 'SELECT * FROM invoices__Line', name: 'All lines' }) });
  assert.equal(res.status, 200);
  files = unzip(Buffer.from(await res.arrayBuffer()));
  assert.equal(rowsIn(files['xl/worksheets/sheet1.xml']), st.tables.find((t) => t.name === 'invoices__Line').rows);
  let saved = await post('/api/queries', { op: 'save', name: 'Big invoices', sql: 'SELECT * FROM invoices__Invoice WHERE CAST("Amount" AS REAL) > 90000' });
  assert.equal(saved.queries[0].name, 'Big invoices');
  saved = await post('/api/queries', { op: 'delete', name: 'Big invoices' });
  assert.equal(saved.queries.length, 0);
  ok('query results to Excel, saved queries');
} finally {
  srv.kill();
  await wait(300);
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${passed} test groups passed`);
