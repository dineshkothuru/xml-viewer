// Loads a synthetic folder of linked files and checks the tables and the suggested links.
// Run: node --disable-warning=ExperimentalWarning explorer/test/loader.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { makeLinked } from './make-linked.mjs';
import { buildDatabase } from '../loader.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xml-explorer-test-'));
const folder = path.join(dir, 'data');
const counts = makeLinked(folder);
const dbPath = path.join(dir, 'test.db');
const t0 = performance.now();
const summary = buildDatabase(folder, dbPath);
console.log('loaded in', ((performance.now() - t0) / 1000).toFixed(1), 's', summary);
const db = new DatabaseSync(dbPath, { readOnly: true });
let passed = 0;
const ok = (name) => { passed++; console.log('ok  ' + name); };

const tables = db.prepare('SELECT * FROM _tables ORDER BY ord').all();
const T = Object.fromEntries(tables.map((t) => [t.name, t]));
console.log(tables.map((t) => `${t.name} "${t.label}" rows=${t.rows} parent=${t.parent} title=${t.title_col}`).join('\n'));

// every repeating element at every depth is a table, under the right parent
assert.equal(T.invoices__Invoice.rows, counts.invoices);
assert.equal(T.invoices__Invoice.parent, 'invoices');
assert.equal(T.invoices__Line.parent, 'invoices__Invoice');
assert.equal(T.invoices__Tax.parent, 'invoices__Line');
assert.equal(T.payments__Payment.rows, counts.payments);
assert.equal(T.contracts__Term.parent, 'contracts__Contract');
assert.equal(T.budgets__Budget.rows, counts.budgets);
assert.equal(T.invoices.is_root, 1);
// one invoice in 3,000 has two discounts: that is enough to make Discount a list
assert.equal(T.invoices__Discount.rows, 4);
assert.equal(T.invoices__Discount.parent, 'invoices__Invoice');
assert.equal(T.invoices__Discount.max_per, 2);
assert.equal(T.invoices__Line.max_per, 4);
assert.equal(T.invoices__Line.checked, counts.invoices);
ok('repeating elements at every depth become linked tables');

// single nested objects at any depth become columns
const icols = db.prepare("SELECT key FROM _columns WHERE tbl = 'invoices__Invoice' ORDER BY ord").all().map((c) => c.key);
assert.deepEqual(icols, ['@RowId', '@InvoiceNo', '@ContractRef', '@CostCentre', 'Date', 'Customer/Name', 'Customer/Address/City', 'Customer/Address/Pin', 'Amount']);
const rootCols = db.prepare("SELECT key FROM _columns WHERE tbl = 'invoices' ORDER BY ord").all().map((c) => c.key);
assert.deepEqual(rootCols, ['Header/Company', 'Header/Currency']);
assert.equal(db.prepare('SELECT "Header_Company" v FROM invoices').get().v, 'Example & Co');
ok('nested single objects become columns at any depth');

// a tax row points at its line, the line at its invoice
const tax = db.prepare('SELECT * FROM invoices__Tax WHERE _id = 1').get();
const line = db.prepare('SELECT * FROM invoices__Line WHERE _id = ?').get(tax._parent);
const inv = db.prepare('SELECT * FROM invoices__Invoice WHERE _id = ?').get(line._parent);
assert.equal(inv.InvoiceNo, 'INV-1000');
assert.equal(line.No, '1');
assert.equal(T.invoices__Invoice.title_col, 'InvoiceNo');
assert.equal(T.contracts__Contract.title_col, 'Id');
ok('parent links and record titles');

// suggested links
const links = db.prepare('SELECT * FROM _links ORDER BY score DESC').all();
console.log(links.map((l) => `${l.status.padEnd(9)} ${l.from_tbl}.${l.from_col} -> ${l.to_tbl}.${l.to_col}  match ${(l.matched * 100).toFixed(0)}% score ${l.score.toFixed(2)}${l.normalized ? ' normalised' : ''}`).join('\n'));
const find = (a, b) => links.find((l) => l.from_tbl + '.' + l.from_col === a && l.to_tbl + '.' + l.to_col === b);
const pay = find('payments__Payment.InvoiceRef', 'invoices__Invoice.InvoiceNo');
assert.ok(pay && pay.status === 'active' && pay.matched > 0.95 && !pay.normalized);
const con = find('invoices__Invoice.ContractRef', 'contracts__Contract.Id');
assert.ok(con && con.status === 'active');
const bud = find('invoices__Invoice.CostCentre', 'budgets__Budget.Code');
assert.ok(bud && bud.normalized === 1 && bud.status === 'suggested', 'budget link is suggested, normalised');
for (const l of links) {
  for (const c of [l.from_col, l.to_col]) assert.ok(!['RowId', 'Amount', 'Qty', 'No', 'seq', 'Rate', 'Limit', 'Value'].includes(c), 'no link on row numbers, amounts or counters: ' + l.from_col + ' -> ' + l.to_col);
}
// two lookups from Budget to the same Contract, and a second lookup from Payment to Invoice
assert.equal(find('budgets__Budget.ContractId', 'contracts__Contract.Id')?.status, 'active');
assert.equal(find('budgets__Budget.CtNumber', 'contracts__Contract.CtNumber')?.status, 'active');
assert.equal(find('payments__Payment.AdjustsInvoice', 'invoices__Invoice.InvoiceNo')?.status, 'active');
assert.equal(links.length, 6);
ok('links suggested from matching values, no false links');

// the normalised copy exists for active normalised links only, indexes exist for active ones
const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'payments__Payment'").all().map((r) => r.name);
assert.ok(idx.includes('ix_payments__Payment_InvoiceRef'));
ok('active links are indexed');

db.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} test groups passed`);
