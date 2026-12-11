// Tests the parser, search, paths, formatting and table model inside index.html.
// Run: node test/core.test.mjs            (correctness)
//      node test/core.test.mjs --big      (also a ~63 MB synthetic file for speed)
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { crc32 as zlibCrc, inflateRawSync } from 'node:zlib';
import { makeSample } from './make-sample.mjs';

const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const src = /<script id="core">([\s\S]*?)<\/script>/.exec(html)[1];
const g = {};
new Function('window', src)(g);
const X = g.XCore;
const run = (gen) => { let r; while (!(r = gen.next()).done); return r.value; };
const parse = (s) => run(X.parseGen(s));
const names = (d, ids) => Array.from(ids, (n) => d.name(n) || '#' + d.type[n]);
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('ok  ' + name); };

const tricky = `<?xml version="1.0" encoding="ISO-8859-1"?>
<!DOCTYPE catalog [ <!ELEMENT catalog ANY> <!ENTITY x "y>"> ]>
<!-- top comment -->
<catalog xmlns:p="urn:p" version="2">
  <item id="1" note="a > b" p:kind='x'>
    <name>Tom &amp; Jerry</name>
    <price currency="USD">10.50</price>
    <tags><tag>cartoon</tag><tag>classic</tag></tags>
  </item>
  <item id="2"><name><![CDATA[<raw> & ]] stuff]]></name><price currency="EUR">99</price><empty/><blank></blank></item>
  <p:item id="3"><name>Third</name><price>5</price></p:item>
  <mixed>Hello <b>bold</b> world</mixed>
</catalog>`;

test('parses tricky input without warnings', () => {
  const d = parse(tricky);
  assert.equal(d.warnCount, 0, JSON.stringify(d.warnings));
  assert.equal(d.name(d.rootEl), 'catalog');
  assert.equal(d.elTotal, 17);
  const item1 = d.xpath('/catalog/item[1]')[0];
  const as = d.attrs(item1);
  assert.deepEqual(as.map((a) => [a.name, a.value]), [['id', '1'], ['note', 'a > b'], ['p:kind', 'x']]);
  const nm = d.xpath('//item[1]/name')[0];
  assert.ok(d.flags[nm] & X.F_INLINE);
  assert.equal(d.inlineText(nm), 'Tom & Jerry');
  const cd = d.xpath('//item[2]/name')[0];
  assert.equal(d.inlineText(cd), '<raw> & ]] stuff');
  assert.ok(d.flags[d.xpath('//empty')[0]] & X.F_SELF);
  assert.equal(d.childCount[d.xpath('//blank')[0]], 0);
  const mixed = d.xpath('//mixed')[0];
  assert.equal(d.textContent(mixed), 'Hello bold world');
  assert.equal(d.path(d.xpath('//tag[2]')[0]), '/catalog/item[1]/tags/tag[2]');
});

test('paths: predicates, functions, local names, attributes', () => {
  const d = parse(tricky);
  assert.deepEqual(names(d, d.xpath('//item')), ['item', 'item', 'p:item']);
  assert.deepEqual(names(d, d.xpath('//p:item')), ['p:item']);
  assert.equal(d.xpath('//item[@id="2"]').length, 1);
  assert.equal(d.xpath("//item[@id!='2']").length, 2);
  assert.equal(d.xpath('//item[price > 9]').length, 2);
  assert.equal(d.xpath('//item[price < 9 or @id=1]').length, 2);
  assert.equal(d.xpath('//item[contains(name, "Jerry")]').length, 1);
  assert.equal(d.xpath('//item[contains(lower-case(name), "third")]').length, 1);
  assert.equal(d.xpath('//item[last()]').length, 1);
  assert.equal(d.xpath('//tag[2]').length, 1);
  assert.equal(d.xpath('//price/@currency').length, 2);
  assert.equal(d.xpath('//item[not(@note)]').length, 2);
  assert.equal(d.xpath('//item[count(*) = 4]').length, 1);
  assert.equal(d.xpath('name').length, 3);
  assert.equal(d.xpath('//name/..').length, 3);
  assert.equal(d.xpath('/catalog/*').length, 4);
  assert.equal(d.xpath('//mixed/text()').length, 2);
  assert.equal(d.xpath('//tags/tag[.="classic"]').length, 1);
  assert.throws(() => d.xpath('//item[@id='), /Expected/);
  assert.throws(() => d.xpath('//item[foo()]'), /Unsupported/);
});

test('text search with scopes, case, regex, whole word', () => {
  const d = parse(tricky);
  const s = (q, o = {}) => run(d.searchGen(q, { caseSensitive: false, wholeWord: false, regex: false, ...o, scopes: { names: true, attrNames: true, attrValues: true, text: true, comments: true, ...(o.scopes || {}) } }));
  assert.equal(s('item').hits.length, 3);           // only start tags count, end tags are skipped
  assert.equal(s('ITEM', { caseSensitive: true }).hits.length, 0);
  assert.equal(s('currency').hits.length, 2);
  assert.equal(s('currency', { scopes: { attrNames: false } }).hits.length, 0);
  assert.equal(s('USD', { scopes: { attrValues: false } }).hits.length, 0);
  assert.equal(s('USD').hits.length, 1);
  const r = s('jerry'); assert.equal(r.hits.length, 1); assert.equal(d.name(r.hits[0]), 'name'); // inline text maps to its element
  assert.equal(s('class', { wholeWord: true }).hits.length, 0);
  assert.equal(s("c\\w+n", { regex: true }).hits.length, 5);  // encoding, comment, 2x currency, cartoon
  assert.equal(s('top comment').hits.length, 1);
  assert.equal(s('top comment', { scopes: { comments: false } }).hits.length, 0);
});

test('formatting round-trips to the same structure', () => {
  const d = parse(tricky);
  const p = d.pretty(0, '  ');
  assert.ok(p.text.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n'));
  assert.ok(p.text.includes('\n  <item id="1" note="a > b" p:kind=\'x\'>\n    <name>Tom &amp; Jerry</name>\n'));
  const d2 = parse(p.text);
  assert.equal(d2.warnCount, 0);
  assert.equal(d2.elTotal, d.elTotal);
  assert.deepEqual(names(d2, d2.xpath('//*')), names(d, d.xpath('//*')));
  const part = d.pretty(d.xpath('//tags')[0], '  ').text;
  assert.equal(part, '<tags>\n  <tag>cartoon</tag>\n  <tag>classic</tag>\n</tags>\n');
});

test('malformed input is tolerated and reported', () => {
  const d = parse('<a><b><c>text</b><d/></x></a><');
  assert.ok(d.warnCount >= 2);
  assert.ok(d.flags[d.xpath('//c')[0]] & X.F_UNCLOSED);
  assert.equal(d.xpath('//d').length, 1);
  assert.ok(d.warnings.every((w) => w.line === 1));
  const pretty = d.pretty(0, '  ').text;
  assert.equal(parse(pretty).elTotal, d.elTotal);
});

test('single-line input and tables across all records', () => {
  const xml = '<orders>' + Array.from({ length: 50 }, (_, i) => `<order id="${i}"><customer><name>C${i}</name><city>X</city></customer><total>${i * 2}</total><lines><line sku="A${i}"><qty>1</qty></line>${i % 2 ? '' : `<line sku="B${i}"><qty>2</qty></line>`}</lines></order>`).join('') + '<meta/></orders>';
  const d = parse(xml);
  const pi = d.pathInfo();
  const pOrder = pi.pathOf[d.xpath('//order[1]')[0]], pLine = pi.pathOf[d.xpath('//line[1]')[0]];
  // the repeating lists, found from the structure
  assert.deepEqual(d.repeatingPaths().map((p) => d.pathString(p)), ['/orders/order', '/orders/order/lines/line']);
  // any node inside an order belongs to the order list; inside a line, to the line list
  assert.equal(d.tablePathFor(d.xpath('//order[7]/customer/name')[0]), pOrder);
  assert.equal(d.tablePathFor(d.xpath('//order[7]/lines/line[1]/qty')[0]), pLine);
  // an order with a single line still belongs to the line list (structure, not this record)
  assert.equal(d.tablePathFor(d.xpath('//order[2]/lines/line')[0]), pLine);
  assert.equal(d.bestTablePath(), pLine);

  const mo = d.pathTable(pOrder);
  assert.equal(mo.records.length, 50);
  assert.deepEqual(mo.cols, ['@id', 'customer/name', 'customer/city', 'total', 'lines']);
  assert.deepEqual(d.tableRow(mo.records[2], mo), ['2', 'C2', 'X', '4', '[2 elements]']);
  assert.deepEqual(d.tableRow(mo.records[3], mo), ['3', 'C3', 'X', '6', '[1 elements]']);

  // every line of every order, each with its order's columns in front
  const ml = d.pathTable(pLine);
  assert.equal(ml.records.length, 75);
  assert.deepEqual(ml.ctxNames, ['order']);
  assert.deepEqual(ml.cols, ['order › @id', 'order › customer/name', 'order › customer/city', 'order › total', '@sku', 'qty']);
  assert.deepEqual(d.tableRow(ml.records[0], ml), ['0', 'C0', 'X', '0', 'A0', '1']);
  assert.deepEqual(d.tableRow(ml.records[1], ml), ['0', 'C0', 'X', '0', 'B0', '2']);
  assert.deepEqual(d.tableRow(ml.records[2], ml), ['1', 'C1', 'X', '2', 'A1', '1']);

  const st = run(d.statsGen());
  assert.equal(st.elements[0].name, 'line');
  assert.equal(st.top[0].count, 51);
  assert.ok(st.paths.length > 5);
});

test('a child that repeats in only one record is still a list', () => {
  // 100 invoices: one has two discounts, one has one, the rest none (3 discounts < 100 parents)
  const xml = '<r>' + Array.from({ length: 100 }, (_, i) => `<inv n="${i}">${i === 4 ? '<d>1</d><d>2</d>' : i === 9 ? '<d>3</d>' : ''}<c>x</c></inv>`).join('') + '</r>';
  const d = parse(xml), pi = d.pathInfo();
  const pD = pi.pathOf[d.xpath('//d[1]')[0]], pC = pi.pathOf[d.xpath('//c[1]')[0]];
  assert.equal(pi.maxPer[pD], 2);
  assert.ok(d.pathRepeats(pD), 'd repeats inside one parent');
  assert.equal(pi.maxPer[pC], 1);
  assert.ok(!d.pathRepeats(pC), 'c is single in every parent');
  // a child that is single per parent but nested under a list is still single
  const d2 = parse('<r><a><b><c/></b><b><c/></b></a><a><b><c/></b></a></r>'), p2 = d2.pathInfo();
  assert.equal(p2.maxPer[p2.pathOf[d2.xpath('//b[1]')[0]]], 2);
  assert.equal(p2.maxPer[p2.pathOf[d2.xpath('//c[1]')[0]]], 1);
});

// Excel: built by xlsxGen, zipped by zipAsync (async, so checked after the sync tests)
async function excelTest() {
  const rows = [['1', 'Tom & "Jerry" <x>', '007'], ['2.50', '', 'a\u0001b']];
  const r = run(X.xlsxGen([{ name: 'line/x?', cols: ['id', 'name', 'code'], count: rows.length, row: (i) => rows[i] }]));
  const parts = await X.zipAsync(r.files);
  const buf = Buffer.concat(parts.map((p) => Buffer.from(p.buffer, p.byteOffset, p.byteLength)));
  assert.equal(buf.readUInt32LE(0), 0x04034b50);
  assert.equal(buf.readUInt32LE(buf.length - 22), 0x06054b50);
  // read the deflated entries back and check sizes and each CRC
  const files = {}; let off = 0;
  while (buf.readUInt32LE(off) === 0x04034b50) {
    assert.equal(buf.readUInt16LE(off + 8), 8);
    const crc = buf.readUInt32LE(off + 14), csize = buf.readUInt32LE(off + 18), size = buf.readUInt32LE(off + 22), nl = buf.readUInt16LE(off + 26);
    const name = buf.toString('utf8', off + 30, off + 30 + nl);
    const data = inflateRawSync(buf.subarray(off + 30 + nl, off + 30 + nl + csize));
    assert.equal(data.length, size, 'size of ' + name);
    assert.equal(zlibCrc(data), crc, 'crc of ' + name);
    files[name] = data.toString('utf8'); off += 30 + nl + csize;
  }
  assert.deepEqual(Object.keys(files).sort(), ['[Content_Types].xml', '_rels/.rels', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml']);
  const sh = files['xl/worksheets/sheet1.xml'];
  assert.ok(sh.includes('<c r="A2"><v>1</v></c>'));                       // numbers stay numbers
  assert.ok(sh.includes('<c r="C2" t="inlineStr"><is><t xml:space="preserve">007</t>')); // leading zeros stay text
  assert.ok(sh.includes('Tom &amp; "Jerry" &lt;x&gt;'));
  assert.ok(sh.includes('>ab<'));                                          // control characters removed
  assert.ok(!sh.includes('r="B3"'));                                       // empty cells are left out
  assert.ok(files['xl/workbook.xml'].includes('name="line_x_"'));
  return buf;
}
{
  const buf = await excelTest(); passed++; console.log('ok  excel workbook is a valid zip with the rows in it');
  if (process.argv[2] && !process.argv[2].startsWith('--')) fs.writeFileSync(process.argv[2], buf);
}

if (process.argv.includes('--big')) {
  const t0 = performance.now();
  const big = makeSample(63 * 1024 * 1024);
  const tGen = performance.now();
  console.log(`\nsynthetic file: ${(big.length / 1048576).toFixed(1)} MB, one line (built in ${((tGen - t0) / 1000).toFixed(1)} s)`);
  const time = (label, fn) => { const s = performance.now(); const v = fn(); console.log(`${label.padEnd(34)} ${((performance.now() - s) / 1000).toFixed(2)} s`); return v; };
  const d = time('parse', () => parse(big));
  console.log(`  nodes ${d.n.toLocaleString()}, elements ${d.elTotal.toLocaleString()}, warnings ${d.warnCount}`);
  assert.equal(d.warnCount, 0);
  const opts = { caseSensitive: false, wholeWord: false, regex: false, scopes: { names: true, attrNames: true, attrValues: true, text: true, comments: true } };
  const r1 = time('text search "hyderabad"', () => run(d.searchGen('hyderabad', opts)));
  console.log(`  ${r1.matches.toLocaleString()} matches in ${r1.hits.length.toLocaleString()} nodes`);
  const r2 = time('text search regex INV-\\d+7\\b', () => run(d.searchGen('INV-\\d+7\\b', { ...opts, regex: true })));
  console.log(`  ${r2.hits.length.toLocaleString()} nodes`);
  const x1 = time('path //invoice[@status="overdue"]', () => d.xpath('//invoice[@status="overdue"]'));
  console.log(`  ${x1.length.toLocaleString()} nodes`);
  const x2 = time('path //invoice[amount > 99000]', () => d.xpath('//invoice[amount > 99000]'));
  console.log(`  ${x2.length.toLocaleString()} nodes`);
  const st = time('overview', () => run(d.statsGen()));
  console.log(`  ${st.elements.length} names, ${st.paths.length - 1} paths, ${st.attrTotal.toLocaleString()} attributes`);
  const out = [];
  time('format whole file', () => run(d.prettyGen(0, '  ', out, 0)));
  const len = out.reduce((a, c) => a + c.length, 0);
  console.log(`  ${(len / 1048576).toFixed(1)} MB formatted`);
  const tm = time('table of every <line> with invoice cols', () => d.pathTable(d.tablePathFor(d.xpath('//invoice[1]/lines/line[1]')[0])));
  console.log(`  ${tm.records.length.toLocaleString()} rows, ${tm.cols.length} columns: ${tm.cols.join(', ')}`);
  const xr = time('excel: build all line rows', () => run(X.xlsxGen([{ name: 'line', cols: tm.cols, count: tm.records.length, row: (i) => d.tableRow(tm.records[i], tm) }])));
  const zs = performance.now(); const zparts = await X.zipAsync(xr.files);
  console.log(`${'excel: compress'.padEnd(34)} ${((performance.now() - zs) / 1000).toFixed(2)} s, ${(zparts.reduce((a, p) => a + p.byteLength, 0) / 1048576).toFixed(1)} MB .xlsx`);
  console.log(`  heap used ${(process.memoryUsage().heapUsed / 1048576).toFixed(0)} MB, array buffers ${(process.memoryUsage().arrayBuffers / 1048576).toFixed(0)} MB`);
}
console.log(`\n${passed} test groups passed`);
