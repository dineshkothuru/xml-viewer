// XML Explorer: a local server for a folder of linked XML files.
// Listens on 127.0.0.1 only. Nothing is sent anywhere: files are read from this
// computer, tables are kept in explorer/data/*.db, and the page talks only to here.
// Start: node --disable-warning=ExperimentalWarning explorer/server.mjs   (or start.cmd)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { X, run, qi, norm, decodeFile, ROOT, SCHEMA_VERSION } from './lib.mjs';
import { listXmlFiles, fingerprint, ensureLinkIndexes } from './loader.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3044;
const HOST = '127.0.0.1';
const DATA = process.env.XE_DATA || path.join(here, 'data');
fs.mkdirSync(DATA, { recursive: true });

const S = { folder: null, dbPath: null, db: null, cat: null, load: null };

// ---------------- database & catalogue ----------------
function openDb(dbPath, folder) {
  if (S.db) { try { S.db.close(); } catch { /* already closed */ } }
  const db = new DatabaseSync(dbPath);
  db.function('xnorm', { deterministic: true }, (v) => norm(v));
  S.db = db; S.dbPath = dbPath; S.folder = folder;
  refreshCatalogue();
}
function refreshCatalogue() {
  const db = S.db;
  const tables = db.prepare('SELECT * FROM _tables ORDER BY ord').all();
  const cols = db.prepare('SELECT * FROM _columns ORDER BY tbl, ord').all();
  const byName = new Map();
  for (const t of tables) { t.cols = []; t.colSet = new Map(); byName.set(t.name, t); }
  for (const c of cols) { const t = byName.get(c.tbl); if (t) { t.cols.push(c); t.colSet.set(c.col, c); } }
  for (const t of tables) t.children = tables.filter((k) => k.parent === t.name).map((k) => k.name);
  const links = db.prepare('SELECT * FROM _links ORDER BY status, score DESC').all();
  const files = db.prepare('SELECT * FROM _files ORDER BY id').all();
  const meta = Object.fromEntries(db.prepare('SELECT key, value FROM _meta').all().map((r) => [r.key, r.value]));
  S.cat = { tables, byName, links, files, meta };
}
function tbl(name) {
  const t = S.cat && S.cat.byName.get(name);
  if (!t) throw httpError(404, 'Unknown table ' + name);
  return t;
}
function column(t, col) {
  const c = t.colSet.get(col);
  if (!c) throw httpError(400, 'Unknown column ' + col);
  return c;
}
const activeLinks = () => S.cat.links.filter((l) => l.status === 'active');
const label = (t, row) => {
  if (t.is_root) return t.label; // a file's own record is named by the file
  const v = t.title_col ? row[t.title_col] : null;
  return v !== null && v !== undefined && v !== '' ? String(v) : t.label + ' ' + row._id;
};
function httpError(code, msg) { const e = new Error(msg); e.code = code; return e; }

// ---------------- loading a folder ----------------
function dbPathFor(folder) {
  return path.join(DATA, crypto.createHash('sha1').update(folder.toLowerCase()).digest('hex').slice(0, 16) + '.db');
}
function cleanFolder(f) { return path.resolve(String(f || '').trim().replace(/^"+|"+$/g, '')); }
function startLoad(folderIn, rebuild) {
  const folder = cleanFolder(folderIn);
  if (!folderIn || !fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw httpError(400, 'That folder does not exist: ' + folder);
  const files = listXmlFiles(folder);
  if (!files.length) throw httpError(400, 'No .xml files in ' + folder);
  if (S.load && S.load.running) throw httpError(409, 'Still loading ' + S.load.folder);
  const dbPath = dbPathFor(folder);
  // already loaded and the files have not changed: open it as it is
  let decisions = [];
  if (fs.existsSync(dbPath)) {
    try {
      const d = new DatabaseSync(dbPath, { readOnly: true });
      const meta = Object.fromEntries(d.prepare('SELECT key, value FROM _meta').all().map((r) => [r.key, r.value]));
      decisions = d.prepare('SELECT * FROM _links WHERE decided = 1').all();
      d.close();
      if (!rebuild && meta.fingerprint === fingerprint(files) && meta.version === String(SCHEMA_VERSION)) {
        openDb(dbPath, folder);
        S.load = { running: false, done: true, cached: true, folder };
        return S.load;
      }
    } catch { /* rebuild below */ }
  }
  if (S.db && S.dbPath === dbPath) { S.db.close(); S.db = null; S.cat = null; }
  S.load = { running: true, folder, stage: 'Starting', file: '', fileIndex: 0, files: files.length, f: 0, started: Date.now() };
  const w = new Worker(new URL('./loader-worker.mjs', import.meta.url), { workerData: { folder, dbPath, decisions } });
  const job = S.load;
  w.on('message', (m) => {
    if (m.type === 'progress') Object.assign(job, m.p);
    else if (m.type === 'done') { job.running = false; job.done = true; job.summary = m.summary; job.seconds = (Date.now() - job.started) / 1000; openDb(dbPath, folder); }
    else if (m.type === 'error') { job.running = false; job.error = m.message; }
  });
  w.on('error', (e) => { job.running = false; job.error = e.message; });
  w.on('exit', (code) => { if (job.running) { job.running = false; job.error = 'The loader stopped (exit code ' + code + ')'; } });
  return S.load;
}
function recentFolders() {
  const out = [];
  for (const f of fs.readdirSync(DATA)) {
    if (!f.endsWith('.db')) continue;
    try {
      const d = new DatabaseSync(path.join(DATA, f), { readOnly: true });
      const meta = Object.fromEntries(d.prepare('SELECT key, value FROM _meta').all().map((r) => [r.key, r.value]));
      const n = d.prepare('SELECT COUNT(*) files FROM _files').get().files;
      const t = d.prepare('SELECT COUNT(*) n, SUM(rows) r FROM _tables').get();
      d.close();
      out.push({ folder: meta.folder, built: meta.built, files: n, tables: t.n, rows: t.r });
    } catch { /* not ours or half written */ }
  }
  return out.sort((a, b) => String(b.built).localeCompare(String(a.built)));
}

// ---------------- reading rows ----------------
function likeArgs(q) {
  return String(q || '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8).map((w) => '%' + w.replace(/[\\%_]/g, (c) => '\\' + c) + '%');
}
// WHERE clause for a list: search words, a parent record, or a column value (a link)
function whereFor(t, p, a = '') {
  const where = [], args = [];
  for (const w of likeArgs(p.q)) { where.push(a + "_text LIKE ? ESCAPE '\\'"); args.push(w); }
  if (p.parent) { where.push(a + '_parent = ?'); args.push(Number(p.parent)); }
  // col/val/norm may repeat: rows matching any of them (a record found through either lookup)
  const cols = p._cols || (p.col ? [{ col: p.col, val: p.val, norm: p.norm }] : []);
  if (cols.length) {
    const any = [];
    for (const f of cols) {
      column(t, f.col);
      if (f.norm === '1') { any.push(a + qi(f.col + '__n') + ' = ?'); args.push(norm(f.val)); }
      else { any.push(a + qi(f.col) + ' = ?'); args.push(String(f.val ?? '')); }
    }
    where.push('(' + any.join(' OR ') + ')');
  }
  return { sql: where.length ? ' WHERE ' + where.join(' AND ') : '', args };
}
function orderFor(t, p) {
  if (!p.sort || p.sort === '_id') return ' ORDER BY _id' + (p.dir === 'desc' ? ' DESC' : '');
  const c = column(t, p.sort);
  const expr = c.numeric ? `CAST(${qi(c.col)} AS REAL)` : `${qi(c.col)} COLLATE NOCASE`;
  return ` ORDER BY ${qi(c.col)} IS NULL OR ${qi(c.col)} = '', ${expr} ${p.dir === 'desc' ? 'DESC' : 'ASC'}, _id`;
}
function rows(p) {
  const t = tbl(p.t), w = whereFor(t, p);
  const limit = Math.min(500, Math.max(1, Number(p.limit) || 100)), offset = Math.max(0, Number(p.offset) || 0);
  const total = S.db.prepare(`SELECT COUNT(*) n FROM ${qi(t.name)}${w.sql}`).get(...w.args).n;
  const sel = ['_id', '_parent', ...t.cols.map((c) => qi(c.col))].join(', ');
  const list = S.db.prepare(`SELECT ${sel} FROM ${qi(t.name)}${w.sql}${orderFor(t, p)} LIMIT ? OFFSET ?`).all(...w.args, limit, offset);
  return { table: t.name, total, offset, rows: list.map((r) => [r._id, r._parent, ...t.cols.map((c) => r[c.col])]) };
}
// a short list for the record page: a few columns, first rows, and the count
function mini(t, whereSql, args, limit = 8) {
  const total = S.db.prepare(`SELECT COUNT(*) n FROM ${qi(t.name)}${whereSql}`).get(...args).n;
  const show = [];
  if (t.title_col) show.push(t.colSet.get(t.title_col));
  for (const c of t.cols) { if (show.length >= 5) break; if (c.col !== t.title_col && c.filled > 0) show.push(c); }
  const list = total ? S.db.prepare(`SELECT * FROM ${qi(t.name)}${whereSql} ORDER BY _id LIMIT ?`).all(...args, limit) : [];
  const out = { table: t.name, label: t.label, total, cols: show.map((c) => c.key), rows: list.map((r) => ({ id: r._id, label: label(t, r), vals: show.map((c) => r[c.col]) })) };
  // exactly one: the page shows it as a box, so send all its filled fields
  if (total === 1) out.fields = t.cols.filter((c) => list[0][c.col] !== null && list[0][c.col] !== '').slice(0, 30).map((c) => ({ key: c.key, value: list[0][c.col] }));
  return out;
}
function linkCond(link, side, value, a = '') {
  const col = side === 'from' ? link.from_col : link.to_col;
  return link.normalized ? { sql: `${a}${qi(col + '__n')} = ?`, args: [norm(value)] } : { sql: `${a}${qi(col)} = ?`, args: [value] };
}
function linkWhere(link, side, value, a = '') { const c = linkCond(link, side, value, a); return { sql: ' WHERE ' + c.sql, args: c.args }; }
// rows of one table that match any of several links (two lookups to the same table)
function anyWhere(pairs, side, a = '') {
  const cs = pairs.map(({ l, v }) => linkCond(l, side, v, a));
  return { sql: ' WHERE (' + cs.map((c) => c.sql).join(' OR ') + ')', args: cs.flatMap((c) => c.args) };
}
function record(p) {
  const t = tbl(p.t), id = Number(p.id);
  const row = S.db.prepare(`SELECT * FROM ${qi(t.name)} WHERE _id = ?`).get(id);
  if (!row) throw httpError(404, 'No such record');
  // ancestors, root first
  const ancestors = [];
  for (let tt = t, r = row; tt.parent && r._parent;) {
    const pt = tbl(tt.parent), pr = S.db.prepare(`SELECT * FROM ${qi(pt.name)} WHERE _id = ?`).get(r._parent);
    if (!pr) break;
    ancestors.unshift({ table: pt.name, tableLabel: pt.label, id: pr._id, label: label(pt, pr) });
    tt = pt; r = pr;
  }
  const outLinks = activeLinks().filter((l) => l.from_tbl === t.name);
  const fields = t.cols.map((c) => {
    const f = { col: c.col, key: c.key, value: row[c.col] };
    const l = outLinks.find((k) => k.from_col === c.col);
    if (l && f.value) f.link = { id: l.id, table: l.to_tbl };
    return f;
  });
  const children = t.children.map((k) => mini(tbl(k), ' WHERE _parent = ?', [id]));
  // records this one points at. Two lookups that find the same record (CONTRACT_ID and
  // CT_NUMBER both finding one Contract) show once, naming both fields.
  const outgoing = [], outByRecord = new Map();
  for (const l of outLinks) {
    const v = row[l.from_col]; if (v === null || v === '') continue;
    const w = linkWhere(l, 'to', v);
    const m = mini(tbl(l.to_tbl), w.sql, w.args, 5);
    const via = { link: l.id, via: t.colSet.get(l.from_col).key, value: v };
    const key = m.total === 1 ? l.to_tbl + '#' + m.rows[0].id : 'link' + l.id;
    if (outByRecord.has(key)) { outByRecord.get(key).vias.push(via); continue; }
    const o = { ...via, vias: [via], ...m };
    outByRecord.set(key, o); outgoing.push(o);
  }
  // records in other tables that point at this one: one list per table, each record once,
  // whichever of that table's lookups finds this record
  const incoming = [], inByTable = new Map();
  for (const l of activeLinks().filter((k) => k.to_tbl === t.name)) {
    const v = row[l.to_col]; if (v === null || v === '') continue;
    if (!inByTable.has(l.from_tbl)) inByTable.set(l.from_tbl, []);
    inByTable.get(l.from_tbl).push({ l, v });
  }
  for (const [ft, pairs] of inByTable) {
    const w = anyWhere(pairs, 'from');
    const m = mini(tbl(ft), w.sql, w.args, 8);
    if (!m.total) continue;
    const vias = pairs.map(({ l, v }) => ({ link: l.id, via: tbl(ft).colSet.get(l.from_col).key, col: l.from_col, normalized: l.normalized, value: v }));
    incoming.push({ links: vias.map((x) => x.link), vias, ...m });
  }
  const file = S.cat.files.find((f) => f.id === t.file_id);
  return { table: t.name, tableLabel: t.label, element: t.element, xpath: t.xpath, file: file && file.name, id, label: label(t, row), ancestors, fields, children, outgoing, incoming, size: row._end - row._start };
}
function search(p) {
  const words = likeArgs(p.q);
  if (!words.length) return { groups: [] };
  const where = ' WHERE ' + words.map(() => "_text LIKE ? ESCAPE '\\'").join(' AND ');
  const groups = [];
  for (const t of S.cat.tables) {
    if (t.is_root) continue;
    const total = S.db.prepare(`SELECT COUNT(*) n FROM ${qi(t.name)}${where}`).get(...words).n;
    if (!total) continue;
    const list = S.db.prepare(`SELECT * FROM ${qi(t.name)}${where} ORDER BY _id LIMIT 6`).all(...words);
    groups.push({ table: t.name, label: t.label, total, rows: list.map((r) => ({ id: r._id, label: label(t, r), hint: hintFor(t, r, words) })) });
  }
  return { groups: groups.sort((a, b) => b.total - a.total) };
}
function hintFor(t, r, words) {
  const w = words[0].slice(1, -1).replace(/\\(.)/g, '$1');
  for (const c of t.cols) { const v = r[c.col]; if (v && String(v).toLowerCase().includes(w)) return c.key + ': ' + String(v).slice(0, 80); }
  return '';
}

// ---------------- XML of one record ----------------
let fileCache = { path: null, mtime: 0, text: null };
function recordXml(p) {
  const t = tbl(p.t);
  const row = S.db.prepare(`SELECT _start, _end FROM ${qi(t.name)} WHERE _id = ?`).get(Number(p.id));
  if (!row) throw httpError(404, 'No such record');
  const file = S.cat.files.find((f) => f.id === t.file_id);
  const st = fs.statSync(file.path);
  if (fileCache.path !== file.path || fileCache.mtime !== st.mtimeMs) fileCache = { path: file.path, mtime: st.mtimeMs, text: decodeFile(file.path).text };
  // full=1 (copy or download): up to 40 MB of XML; otherwise a preview for the page
  const LIMIT = p.full === '1' ? 40000000 : 4000000;
  const slice = fileCache.text.slice(row._start, Math.min(row._end, row._start + LIMIT));
  const doc = run(X.parseGen(slice));
  const pv = doc.pretty(0, '  ', p.full === '1' ? 0 : 300000);
  return { xml: pv.text, truncated: pv.truncated || row._end - row._start > LIMIT, changed: false };
}

// ---------------- Excel ----------------
function ancestorsChain(t) {
  const chain = [];
  for (let k = t.parent ? tbl(t.parent) : null; k && !k.is_root; k = k.parent ? tbl(k.parent) : null) chain.unshift(k);
  return chain;
}
// rows of a list, with the columns of every parent record in front when asked
function sheetFor(t, w, withParents, name) {
  const chain = withParents ? ancestorsChain(t) : [];
  const sel = [], heads = [];
  let joins = '';
  chain.forEach((pt, i) => {
    for (const c of pt.cols) { sel.push(`p${i}.${qi(c.col)}`); heads.push(pt.label + ' › ' + c.key); }
  });
  for (let i = chain.length - 1; i >= 0; i--) joins += ` LEFT JOIN ${qi(chain[i].name)} p${i} ON p${i}._id = ${i === chain.length - 1 ? 'm' : 'p' + (i + 1)}._parent`;
  for (const c of t.cols) { sel.push(`m.${qi(c.col)}`); heads.push(c.key); }
  // w was built with the alias "m." for this table
  const sql = `SELECT ${sel.map((s, i) => s + ' AS c' + i).join(', ')} FROM ${qi(t.name)} m${joins}${w.sql} ORDER BY m._id`;
  const list = S.db.prepare(sql).all(...w.args);
  return { name: name || t.label, cols: heads, count: list.length, row: (i) => heads.map((_, j) => list[i]['c' + j] ?? '') };
}
async function sendXlsx(res, sheets, fileName, maxRows = 3000000) {
  const total = sheets.reduce((a, s) => a + s.count, 0);
  if (total > maxRows) throw httpError(400, `Over ${maxRows / 1e6} million rows. Search first to narrow them down.`);
  const r = run(X.xlsxGen(sheets));
  const parts = await X.zipAsync(r.files);
  const ascii = fileName.replace(/[^\w.-]+/g, '_');
  res.writeHead(200, {
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    'Cache-Control': 'no-store',
  });
  for (const p of parts) res.write(p);
  res.end();
}
async function exportList(res, p) {
  const t = tbl(p.t);
  await sendXlsx(res, [sheetFor(t, whereFor(t, p, 'm.'), p.parents !== '0')], t.label + (p.q || p.parent || p.col ? ' (filtered)' : '') + '.xlsx');
}
async function exportRecord(res, p) {
  const rec = record(p);
  const t = tbl(p.t);
  const sheets = [{
    name: rec.tableLabel + ' ' + rec.label, cols: ['Field', 'Value'],
    count: rec.ancestors.length + rec.fields.length,
    row: (i) => i < rec.ancestors.length ? [rec.ancestors[i].tableLabel, rec.ancestors[i].label] : [rec.fields[i - rec.ancestors.length].key, rec.fields[i - rec.ancestors.length].value ?? ''],
  }];
  for (const k of t.children) { const sh = sheetFor(tbl(k), { sql: ' WHERE m._parent = ?', args: [rec.id] }, false); if (sh.count) sheets.push(sh); }
  const byId = (id) => S.cat.links.find((x) => x.id === id);
  for (const o of rec.outgoing) {
    const pairs = o.vias.map((v) => ({ l: byId(v.link), v: v.value }));
    const sh = sheetFor(tbl(o.table), anyWhere(pairs, 'to', 'm.'), false, o.label + ' (' + o.vias.map((v) => keyShort(v.via)).join(', ') + ')');
    if (sh.count) sheets.push(sh);
  }
  for (const o of rec.incoming) {
    const pairs = o.vias.map((v) => ({ l: byId(v.link), v: v.value }));
    sheets.push(sheetFor(tbl(o.table), anyWhere(pairs, 'from', 'm.'), false));
  }
  await sendXlsx(res, sheets, rec.tableLabel + ' ' + rec.label + '.xlsx');
}

// ---------------- everything at once ----------------
const folderTitle = () => (S.folder || 'export').split(/[\\/]/).filter(Boolean).pop() || 'export';
const keyShort = (k) => String(k).replace(/^.*\//, '').replace(/^@/, '');
const keyName = (k) => (k === 'text()' ? 'value' : String(k).replace(/\/text\(\)$/, ''));
// a sheet whose rows are read from the database only while that sheet is being written
function lazySheet(name, cols, count, sql, args, toRow) {
  let list = null;
  return { name, cols, count, row: (i) => { if (!list) list = S.db.prepare(sql).all(...args); const r = toRow(list[i]); if (i === count - 1) list = null; return r; } };
}
// one workbook: a Contents sheet, a Links sheet, then one sheet per table. Every row
// carries its own id and its parent's id and name, so the sheets join back together.
async function exportAllXlsx(res) {
  const tables = S.cat.tables.filter((t) => t.cols.length && t.rows);
  const sheetName = (t) => (t.is_root ? t.label.replace(/\.[^.]+$/, '') + ' details' : t.label);
  const contents = tables.map((t) => {
    const pt = t.parent && tbl(t.parent);
    return [sheetName(t), S.cat.files.find((f) => f.id === t.file_id).name, t.rows, pt && !pt.is_root ? pt.label : '', t.xpath];
  });
  const links = S.cat.links.filter((l) => l.status === 'active').map((l) => [
    tbl(l.from_tbl).label, keyName(tbl(l.from_tbl).colSet.get(l.from_col).key), tbl(l.to_tbl).label, keyName(tbl(l.to_tbl).colSet.get(l.to_col).key),
    l.normalized ? 'ignoring case, spaces and dashes' : 'exact', l.matched === null ? '' : Math.round(l.matched * 100) + '%']);
  const sheets = [
    { name: 'Contents', cols: ['Sheet', 'File', 'Rows', 'Inside', 'Path in the file'], count: contents.length, row: (i) => contents[i] },
    { name: 'Links', cols: ['From', 'Column', 'Points at', 'Column', 'Match', 'Values found'], count: links.length, row: (i) => links[i] },
  ];
  for (const t of tables) {
    const pt = t.parent && tbl(t.parent), withParent = pt && !pt.is_root;
    const ptitle = withParent && pt.title_col ? pt.colSet.get(pt.title_col) : null;
    const cols = [t.label + ' id'];
    if (withParent) { cols.push(pt.label + ' id'); if (ptitle) cols.push(pt.label + ' › ' + keyName(ptitle.key)); }
    for (const c of t.cols) cols.push(keyName(c.key));
    const sel = ['m._id AS _a', 'm._parent AS _b', ptitle ? `p.${qi(ptitle.col)} AS _c` : 'NULL AS _c', ...t.cols.map((c, j) => `m.${qi(c.col)} AS c${j}`)];
    const sql = `SELECT ${sel.join(', ')} FROM ${qi(t.name)} m${ptitle ? ` LEFT JOIN ${qi(pt.name)} p ON p._id = m._parent` : ''} ORDER BY m._id`;
    sheets.push(lazySheet(sheetName(t), cols, t.rows, sql, [], (r) => {
      const out = [r._a];
      if (withParent) { out.push(r._b ?? ''); if (ptitle) out.push(r._c ?? ''); }
      for (let j = 0; j < t.cols.length; j++) out.push(r['c' + j] ?? '');
      return out;
    }));
  }
  await sendXlsx(res, sheets, folderTitle() + ' - all tables.xlsx', 8000000);
}
// every file of the folder in one formatted XML document, written as it is produced
async function exportAllXml(res) {
  const name = folderTitle() + ' - all files.xml';
  const attr = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const write = (c) => (res.write(c) ? Promise.resolve() : new Promise((r) => res.once('drain', r)));
  res.writeHead(200, {
    'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Disposition': `attachment; filename="${name.replace(/[^\w.-]+/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
  });
  const files = S.cat.files;
  await write(`<?xml version="1.0" encoding="UTF-8"?>\n<Folder path="${attr(S.folder)}" exported="${new Date().toISOString()}" files="${files.length}">\n`);
  for (const f of files) {
    if (f.error || !fs.existsSync(f.path)) { await write(`<!-- ${attr(f.name)} could not be read -->\n`); continue; }
    const doc = run(X.parseGen(decodeFile(f.path).text));
    if (doc.rootEl < 0) continue;
    await write(`<File name="${attr(f.name)}">\n`);
    const out = [], g = doc.prettyGen(doc.rootEl, '  ', out, 0);
    while (!g.next().done) while (out.length) await write(out.shift());
    while (out.length) await write(out.shift());
    await write('</File>\n');
  }
  res.end('</Folder>\n');
}

// ---------------- SQL queries ----------------
// Only one SELECT (or WITH ... SELECT) at a time. It runs on a read-only connection in its
// own thread, which is stopped after QUERY_SECONDS, so a query can neither change the data
// nor hang the app.
const QUERY_SECONDS = 120;
function checkSql(sqlIn) {
  const sql = String(sqlIn || '').trim().replace(/;\s*$/, '');
  // look at the query without comments and string contents
  let bare = '', q = '';
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (q) { if (ch === q) q = ''; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { q = ch; bare += ' '; continue; }
    if (ch === '[') { const e = sql.indexOf(']', i); i = e < 0 ? sql.length : e; bare += ' '; continue; }
    if (ch === '-' && sql[i + 1] === '-') { const e = sql.indexOf('\n', i); i = e < 0 ? sql.length : e; bare += ' '; continue; }
    if (ch === '/' && sql[i + 1] === '*') { const e = sql.indexOf('*/', i + 2); i = e < 0 ? sql.length : e + 1; bare += ' '; continue; }
    bare += ch;
  }
  bare = bare.trim();
  if (!bare) throw httpError(400, 'Type a query first');
  if (bare.includes(';')) throw httpError(400, 'Run one query at a time (remove the ";" in the middle).');
  if (!/^\(*\s*(select|with|values)\b/i.test(bare)) throw httpError(400, 'Only SELECT queries can run here. The tables are read-only.');
  if (/\b(attach|detach)\b/i.test(bare) || /\bpragma\s+\w+\s*=/i.test(bare)) throw httpError(400, 'That command is not allowed here.');
  return sql;
}
function runQuery(sql, mode, limit, name) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./query-worker.mjs', import.meta.url), { workerData: { dbPath: S.dbPath, sql, limit, mode, name } });
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; w.terminate(); reject(httpError(408, `The query ran for over ${QUERY_SECONDS / 60} minutes and was stopped. Add a WHERE or a LIMIT.`)); } }, QUERY_SECONDS * 1000);
    w.on('message', (m) => { if (done) return; done = true; clearTimeout(timer); m.type === 'error' ? reject(httpError(400, m.message)) : resolve(m); w.terminate(); });
    w.on('error', (e) => { if (!done) { done = true; clearTimeout(timer); reject(httpError(500, e.message)); } });
    w.on('exit', () => { if (!done) { done = true; clearTimeout(timer); reject(httpError(500, 'The query stopped unexpectedly')); } });
  });
}
// For each result column: a readable heading, whether to hide it (internal columns from
// SELECT *), and whether its values open a record: a record id, a unique key such as
// InvoiceNo, or a lookup such as InvoiceRef that points at another table's record.
function describeColumns(meta) {
  return meta.map((m) => {
    const t = m.table && S.cat.byName.get(m.table);
    const c = t && m.column ? m.column : null;
    const aliased = !c || m.name !== c;
    const out = { name: m.name, label: m.name, hidden: false, link: null };
    if (!t || !c) return out;
    if (!aliased) {
      if (c.startsWith('_') && c !== '_id') out.hidden = true;
      if (c.endsWith('__n')) out.hidden = true;
      const col = t.colSet.get(c);
      if (col) out.label = col.key;
      if (c === '_id') { out.label = t.label + ' id'; out.hidden = true; }
    }
    const col = t.colSet.get(c);
    if (c === '_id') out.link = { table: t.name, by: 'id' };
    else if (col && (c === t.title_col || (col.filled > 0 && col.distinct_n === col.filled && col.filled >= 0.9 * t.rows))) out.link = { table: t.name, by: 'col', col: c };
    else {
      const l = activeLinks().find((k) => k.from_tbl === t.name && k.from_col === c);
      if (l) out.link = { table: l.to_tbl, by: 'link', link: l.id };
    }
    if (out.link) out.link.label = tbl(out.link.table).label;
    return out;
  });
}
async function queryRows(b) {
  const m = await runQuery(checkSql(b.sql), 'rows', 5000);
  return { cols: describeColumns(m.meta), rows: m.rows, truncated: m.truncated, ms: m.ms };
}
// the record a query result cell stands for
function findRecord(p) {
  const t = tbl(p.t);
  if (p.by === 'id') return { table: t.name, id: Number(p.val) };
  let r = null;
  if (p.by === 'col') { column(t, p.col); r = S.db.prepare(`SELECT _id FROM ${qi(t.name)} WHERE ${qi(p.col)} = ? LIMIT 1`).get(String(p.val)); }
  else if (p.by === 'link') {
    const l = S.cat.links.find((x) => x.id === Number(p.link));
    if (!l) throw httpError(404, 'No such link');
    const w = linkWhere(l, 'to', String(p.val));
    r = S.db.prepare(`SELECT _id FROM ${qi(l.to_tbl)}${w.sql} LIMIT 1`).get(...w.args);
  }
  if (!r) throw httpError(404, 'No ' + t.label + ' record with ' + p.val);
  return { table: t.name, id: r._id };
}
async function queryExport(res, b) {
  const name = String(b.name || 'Query').slice(0, 60);
  const m = await runQuery(checkSql(b.sql), 'xlsx', 3000000, name);
  const fileName = name + (m.truncated ? ' (first 3 million rows)' : '') + '.xlsx';
  res.writeHead(200, {
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Cache-Control': 'no-store',
    'Content-Disposition': `attachment; filename="${fileName.replace(/[^\w.-]+/g, '_')}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
  });
  for (const part of m.parts) res.write(part);
  res.end();
}
// saved queries, one file per folder next to its tables (explorer/data, never in git)
const queriesFile = () => S.dbPath.replace(/\.db$/, '.queries.json');
function savedQueries() { try { return JSON.parse(fs.readFileSync(queriesFile(), 'utf8')); } catch { return []; } }
function changeQueries(b) {
  let list = savedQueries();
  const name = String(b.name || '').trim().slice(0, 80);
  if (!name) throw httpError(400, 'Give the query a name');
  if (b.op === 'save') { checkSql(b.sql); list = list.filter((x) => x.name !== name); list.unshift({ name, sql: String(b.sql), saved: new Date().toISOString() }); }
  else if (b.op === 'delete') list = list.filter((x) => x.name !== name);
  else throw httpError(400, 'Unknown change');
  fs.writeFileSync(queriesFile(), JSON.stringify(list, null, 2));
  return { queries: list };
}

// ---------------- links ----------------
function changeLink(b) {
  const db = S.db;
  if (b.op === 'add') {
    const ft = tbl(b.from_tbl), tt = tbl(b.to_tbl);
    column(ft, b.from_col); column(tt, b.to_col);
    if (ft.name === tt.name && b.from_col === b.to_col) throw httpError(400, 'Pick two different columns');
    const normalized = b.normalized ? 1 : 0;
    const vals = db.prepare(`SELECT DISTINCT ${qi(b.from_col)} v FROM ${qi(ft.name)} WHERE ${qi(b.from_col)} IS NOT NULL AND ${qi(b.from_col)} <> '' LIMIT 3000`).all().map((r) => r.v);
    const keys = new Set(db.prepare(`SELECT ${qi(b.to_col)} v FROM ${qi(tt.name)} WHERE ${qi(b.to_col)} IS NOT NULL`).all().map((r) => normalized ? norm(r.v) : r.v));
    const hits = vals.filter((v) => keys.has(normalized ? norm(v) : v));
    const cur = db.prepare('SELECT id FROM _links WHERE from_tbl = ? AND from_col = ? AND to_tbl = ? AND to_col = ?').get(ft.name, b.from_col, tt.name, b.to_col);
    if (cur) db.prepare("UPDATE _links SET status = 'active', normalized = ?, decided = 1, matched = ?, hits = ?, sampled = ? WHERE id = ?").run(normalized, vals.length ? hits.length / vals.length : 0, hits.length, vals.length, cur.id);
    else db.prepare("INSERT INTO _links (from_tbl, from_col, to_tbl, to_col, normalized, status, origin, score, matched, hits, sampled, samples, decided) VALUES (?,?,?,?,?,'active','user',NULL,?,?,?,?,1)")
      .run(ft.name, b.from_col, tt.name, b.to_col, normalized, vals.length ? hits.length / vals.length : 0, hits.length, vals.length, JSON.stringify(hits.slice(0, 3)));
    ensureLinkIndexes(db, { from_tbl: ft.name, from_col: b.from_col, to_tbl: tt.name, to_col: b.to_col, normalized });
  } else {
    const l = db.prepare('SELECT * FROM _links WHERE id = ?').get(Number(b.id));
    if (!l) throw httpError(404, 'No such link');
    const status = { activate: 'active', reject: 'rejected', restore: 'suggested' }[b.op];
    if (!status) throw httpError(400, 'Unknown change');
    db.prepare('UPDATE _links SET status = ?, decided = 1 WHERE id = ?').run(status, l.id);
    if (status === 'active') ensureLinkIndexes(db, l);
  }
  refreshCatalogue();
  return { links: S.cat.links };
}

// ---------------- folder picker ----------------
function browse(p) {
  if (!p.dir) {
    if (process.platform === 'win32') {
      const drives = [];
      for (let c = 67; c <= 90; c++) { const d = String.fromCharCode(c) + ':\\'; try { fs.accessSync(d); drives.push({ name: d, path: d }); } catch { /* no drive */ } }
      return { dir: '', parent: null, dirs: drives, xml: 0 };
    }
    p.dir = '/';
  }
  const dir = cleanFolder(p.dir);
  const dirs = []; let xml = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.') || e.name.startsWith('$')) continue;
    if (e.isDirectory()) dirs.push({ name: e.name, path: path.join(dir, e.name) });
    else if (/\.xml$/i.test(e.name)) xml++;
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  const parent = path.dirname(dir) === dir ? '' : path.dirname(dir);
  return { dir, parent, dirs: dirs.slice(0, 500), xml };
}

// ---------------- state for the page ----------------
function state() {
  const out = { load: S.load, folder: S.folder, recent: recentFolders() };
  if (S.cat) {
    out.meta = S.cat.meta;
    out.files = S.cat.files.map(({ id, name, size, encoding, elements, warnings, error }) => ({ id, name, size, encoding, elements, warnings, error }));
    out.tables = S.cat.tables.map((t) => ({
      name: t.name, label: t.label, element: t.element, file_id: t.file_id, xpath: t.xpath, parent: t.parent, depth: t.depth, rows: t.rows,
      title_col: t.title_col, is_root: t.is_root, children: t.children, max_per: t.max_per, checked: t.checked,
      cols: t.cols.map((c) => ({ col: c.col, key: c.key, numeric: c.numeric, filled: c.filled, distinct: c.distinct_n, maxLen: c.max_len })),
    }));
    out.links = S.cat.links;
  }
  return out;
}

// ---------------- http ----------------
const PAGE_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";
function send(res, code, body, type) {
  res.writeHead(code, { 'Content-Type': type || 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
}
const json = (res, code, obj) => send(res, code, JSON.stringify(obj), 'application/json; charset=utf-8');
function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = ''; req.on('data', (c) => { b += c; if (b.length > 1e6) reject(httpError(413, 'Too large')); });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch { reject(httpError(400, 'Bad JSON')); } });
  });
}
const server = http.createServer(async (req, res) => {
  try {
    // only this computer's browser, and only pages served from here
    const host = req.headers.host || '';
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host)) return send(res, 403, 'Forbidden');
    const origin = req.headers.origin;
    if (origin && origin !== 'http://' + host) return send(res, 403, 'Forbidden');
    if (req.headers['sec-fetch-site'] === 'cross-site') return send(res, 403, 'Forbidden');
    const url = new URL(req.url, 'http://' + host);
    const p = Object.fromEntries(url.searchParams);
    const cols = url.searchParams.getAll('col');
    if (cols.length > 1) { const vals = url.searchParams.getAll('val'), norms = url.searchParams.getAll('norm'); p._cols = cols.map((col, i) => ({ col, val: vals[i], norm: norms[i] })); }
    const route = req.method + ' ' + url.pathname;
    if (route === 'GET /' || route === 'GET /index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': PAGE_CSP, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      return res.end(fs.readFileSync(path.join(here, 'public', 'explorer.html')));
    }
    if (route === 'GET /viewer') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(path.join(ROOT, 'index.html')));
    }
    if (route === 'GET /api/state') return json(res, 200, state());
    if (route === 'GET /api/browse') return json(res, 200, browse(p));
    if (route === 'POST /api/load') { const b = await readBody(req); return json(res, 200, startLoad(b.folder, !!b.rebuild)); }
    if (!url.pathname.startsWith('/api/')) return send(res, 404, 'Not found');
    if (!S.db) throw httpError(409, 'Load a folder first');
    if (S.load && S.load.running) throw httpError(409, 'Still loading');
    switch (route) {
      case 'GET /api/rows': return json(res, 200, rows(p));
      case 'GET /api/record': return json(res, 200, record(p));
      case 'GET /api/search': return json(res, 200, search(p));
      case 'GET /api/xml': return json(res, 200, recordXml(p));
      case 'GET /api/export': return await exportList(res, p);
      case 'GET /api/export-record': return await exportRecord(res, p);
      case 'GET /api/export-all-xlsx': return await exportAllXlsx(res);
      case 'GET /api/export-all-xml': return await exportAllXml(res);
      case 'POST /api/links': return json(res, 200, changeLink(await readBody(req)));
      case 'POST /api/query': return json(res, 200, await queryRows(await readBody(req)));
      case 'POST /api/query-export': return await queryExport(res, await readBody(req));
      case 'GET /api/queries': return json(res, 200, { queries: savedQueries() });
      case 'GET /api/find': return json(res, 200, findRecord(p));
      case 'POST /api/queries': return json(res, 200, changeQueries(await readBody(req)));
    }
    send(res, 404, 'Not found');
  } catch (e) {
    if (!res.headersSent) json(res, e.code && e.code >= 400 && e.code < 600 ? e.code : 500, { error: e.message });
    else res.end();
  }
});
server.listen(PORT, HOST, () => {
  console.log(`XML Explorer is running at http://${HOST}:${PORT}  (this computer only; press Ctrl+C to stop)`);
  // reopen the most recent folder, so a restart lands where you were
  const last = recentFolders()[0];
  if (last && last.folder && fs.existsSync(last.folder)) { try { startLoad(last.folder, false); } catch { /* pick a folder in the page */ } }
});
