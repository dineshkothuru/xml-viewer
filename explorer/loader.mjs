// Turns a folder of XML files into one SQLite database.
//
// The same generic rule runs at every depth of every file:
//   * the root element of each file becomes a one-row table (the file's own record)
//   * every element that repeats anywhere (an <Invoice> under <Invoices>, a <Line>
//     under <Lines>, a <Tax> under a <Line>, ...) becomes a table, one row per element,
//     with _parent pointing at the row of the nearest table above it
//   * everything else inside a record (attributes, single child elements, nested
//     single objects at any depth) becomes columns: "@id", "customer/name",
//     "customer/address/city"
// Then links between tables are suggested by matching values (see computeLinks).
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { X, run, decodeFile, qi, norm, sqlName, tokens, STOP, SCHEMA_VERSION } from './lib.mjs';

const RESERVED = new Set(['_id', '_parent', '_start', '_end', '_text', '_more']);
const MAX_COLS = 1000;
const NUM = /^-?\d+(\.\d+)?$/;
const DATE = /^\d{4}-\d{2}-\d{2}/;

export function listXmlFiles(folder) {
  const out = [];
  const walk = (dir, depth) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 4) walk(p, depth + 1); }
      else if (/\.xml$/i.test(e.name)) out.push(p);
    }
  };
  walk(folder, 0);
  return out.sort();
}
export function fingerprint(files) {
  return files.map((f) => { const s = fs.statSync(f); return f + '|' + s.size + '|' + Math.round(s.mtimeMs); }).join('\n');
}

export function createSchema(db) {
  db.exec(`
    CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE _files (id INTEGER PRIMARY KEY, path TEXT, name TEXT, size INTEGER, encoding TEXT, elements INTEGER, warnings INTEGER, error TEXT);
    CREATE TABLE _tables (name TEXT PRIMARY KEY, label TEXT, element TEXT, file_id INTEGER, xpath TEXT, parent TEXT, depth INTEGER, rows INTEGER, title_col TEXT, is_root INTEGER, ord INTEGER, max_per INTEGER, checked INTEGER);
    CREATE TABLE _columns (tbl TEXT, col TEXT, key TEXT, ord INTEGER, filled INTEGER, distinct_n INTEGER, numeric INTEGER, decimal INTEGER, all_int INTEGER, int_max REAL, max_len INTEGER, spaced INTEGER, datey INTEGER, PRIMARY KEY (tbl, col));
    CREATE TABLE _links (id INTEGER PRIMARY KEY, from_tbl TEXT, from_col TEXT, to_tbl TEXT, to_col TEXT, normalized INTEGER, status TEXT, origin TEXT, score REAL, matched REAL, hits INTEGER, sampled INTEGER, samples TEXT, decided INTEGER DEFAULT 0);
  `);
}

// index the columns a link joins on; a normalised link gets a stored normalised copy
export function ensureLinkIndexes(db, link) {
  for (const [t, c] of [[link.from_tbl, link.from_col], [link.to_tbl, link.to_col]]) {
    let col = c;
    if (link.normalized) {
      col = c + '__n';
      const has = db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(t, col);
      if (!has) {
        db.exec(`ALTER TABLE ${qi(t)} ADD COLUMN ${qi(col)} TEXT`);
        db.exec(`UPDATE ${qi(t)} SET ${qi(col)} = xnorm(${qi(c)})`);
      }
    }
    db.exec(`CREATE INDEX IF NOT EXISTS ${qi('ix_' + t + '_' + col)} ON ${qi(t)} (${qi(col)})`);
  }
}

export function buildDatabase(folder, dbPath, progress = () => {}, decisions = []) {
  folder = path.resolve(folder);
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new Error('Folder not found: ' + folder);
  const files = listXmlFiles(folder);
  if (!files.length) throw new Error('No .xml files found in ' + folder);
  const tmp = dbPath + '.building';
  for (const f of [tmp, tmp + '-journal', tmp + '-wal']) fs.rmSync(f, { force: true });
  const db = new DatabaseSync(tmp);
  db.function('xnorm', { deterministic: true }, (v) => norm(v));
  db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -262144;');
  createSchema(db);
  const setMeta = db.prepare('INSERT OR REPLACE INTO _meta VALUES (?, ?)');
  setMeta.run('folder', folder);
  setMeta.run('version', String(SCHEMA_VERSION));
  setMeta.run('fingerprint', fingerprint(files));
  setMeta.run('built', new Date().toISOString());

  const used = new Set();
  const uniqueName = (base) => { let n = base, k = 2; while (used.has(n.toLowerCase())) n = base + '_' + k++; used.add(n.toLowerCase()); return n; };
  const insFile = db.prepare('INSERT INTO _files (id, path, name, size, encoding, elements, warnings, error) VALUES (?,?,?,?,?,?,?,?)');
  const insTable = db.prepare('INSERT INTO _tables (name, label, element, file_id, xpath, parent, depth, rows, title_col, is_root, ord, max_per, checked) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const insCol = db.prepare('INSERT INTO _columns VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
  let lastPost = 0, tableOrd = 0;
  const post = (p, force) => { const now = Date.now(); if (force || now - lastPost > 150) { lastPost = now; progress(p); } };
  const t0 = Date.now();

  files.forEach((file, fi) => {
    const base = { file: path.basename(file), fileIndex: fi, files: files.length };
    const size = fs.statSync(file).size;
    post({ ...base, stage: 'Reading', f: 0 }, true);
    let text, enc, doc;
    try {
      ({ text, enc } = decodeFile(file));
      doc = run(X.parseGen(text), (f) => post({ ...base, stage: 'Parsing', f: f * 0.35 }));
      run(doc.pathInfoGen());
    } catch (e) {
      insFile.run(fi + 1, file, base.file, size, enc || '', 0, 0, e.message);
      return;
    }
    insFile.run(fi + 1, file, base.file, size, enc, doc.elTotal, doc.warnCount, doc.rootEl < 0 ? 'No root element' : null);
    if (doc.rootEl < 0) return;

    const pi = doc.pathInfo(), NP = pi.count.length, N = doc.n;
    const rootPath = pi.pathOf[doc.rootEl];
    const isTable = new Uint8Array(NP);
    isTable[rootPath] = 1;
    for (const p of doc.repeatingPaths()) isTable[p] = 1;
    const fileBase = sqlName(base.file.replace(/\.[^.]+$/, ''));
    const T = new Map();
    for (let p = 1; p < NP; p++) {
      if (!isTable[p]) continue;
      let q = pi.parent[p]; while (q > 0 && !isTable[q]) q = pi.parent[q];
      const element = doc.names[pi.nameId[p]], local = X.localName(element);
      T.set(p, {
        p, element, local, parentPath: q > 0 ? q : -1, depth: pi.depth[p], isRoot: p === rootPath,
        sql: uniqueName(p === rootPath ? fileBase : fileBase + '__' + sqlName(local)),
        xpath: doc.pathString(p), keys: [], keyIdx: new Map(), rows: 0,
        // the most of these inside one parent, and how many parents were checked
        maxPer: pi.maxPer[p], checked: q > 0 ? pi.count[pi.parent[p]] : 1,
      });
    }

    // one record -> its columns, walking down through single nested objects at any depth
    const flattenInto = (n, key, cb) => {
      for (const a of doc.attrs(n)) cb(key + '/@' + a.name, a.value === null ? '' : a.value);
      if (doc.flags[n] & X.F_INLINE) { cb(key, doc.inlineText(n, 1000000)); return; }
      if (doc.elCount[n] === 0) { cb(key, doc.childCount[n] ? X.oneLine(doc.textContent(n, 1000000)) : ''); return; }
      let mixed = '';
      for (let c = doc.firstChild[n]; c >= 0; c = doc.nextSibling[c]) {
        const t = doc.type[c];
        if (t === X.EL) { if (!isTable[pi.pathOf[c]]) flattenInto(c, key + '/' + doc.name(c), cb); }
        else if (t === X.TEXT || t === X.CDATA) mixed += doc.nodeText(c, 100000);
      }
      if (mixed.trim()) cb(key + '/text()', X.oneLine(mixed));
    };
    const flattenRecord = (n, cb) => {
      for (const a of doc.attrs(n)) cb('@' + a.name, a.value === null ? '' : a.value);
      if (doc.flags[n] & X.F_INLINE) { cb('text()', doc.inlineText(n, 1000000)); return; }
      let mixed = '';
      for (let c = doc.firstChild[n]; c >= 0; c = doc.nextSibling[c]) {
        const t = doc.type[c];
        if (t === X.EL) { if (!isTable[pi.pathOf[c]]) flattenInto(c, doc.name(c), cb); }
        else if (t === X.TEXT || t === X.CDATA) mixed += doc.nodeText(c, 100000);
      }
      if (mixed.trim()) cb('text()', X.oneLine(mixed));
    };

    // pass 1: the columns of every table
    for (let i = 1; i < N; i++) {
      if (doc.type[i] !== X.EL || !isTable[pi.pathOf[i]]) continue;
      if ((i & 65535) === 0) post({ ...base, stage: 'Finding columns', f: 0.35 + 0.15 * i / N });
      const t = T.get(pi.pathOf[i]);
      flattenRecord(i, (k) => { if (!t.keyIdx.has(k)) { t.keyIdx.set(k, t.keys.length); t.keys.push(k); } });
    }
    for (const t of T.values()) {
      const names = new Set(RESERVED), cols = [];
      for (const k of t.keys.slice(0, MAX_COLS)) {
        const b = sqlName(k === 'text()' ? 'value' : k.replace(/\/text\(\)$/, ''));
        let c = b, n = 2; while (names.has(c.toLowerCase())) c = b + '_' + n++;
        names.add(c.toLowerCase()); cols.push(c);
      }
      t.cols = cols; t.more = t.keys.length > MAX_COLS;
      db.exec(`CREATE TABLE ${qi(t.sql)} (_id INTEGER PRIMARY KEY, _parent INTEGER, _start INTEGER, _end INTEGER, _text TEXT${cols.map((c) => ', ' + qi(c) + ' TEXT').join('')}${t.more ? ', _more TEXT' : ''})`);
      t.stmt = db.prepare(`INSERT INTO ${qi(t.sql)} VALUES (${new Array(5 + cols.length + (t.more ? 1 : 0)).fill('?').join(',')})`);
      t.stats = cols.map(() => ({ filled: 0, numeric: 0, decimal: 0, allInt: true, intMax: 0, maxLen: 0, spaced: 0, datey: 0, set: new Set(), capped: false }));
    }

    // pass 2: rows
    const rowIdOf = new Int32Array(N);
    db.exec('BEGIN');
    for (let i = 1; i < N; i++) {
      if (doc.type[i] !== X.EL) continue;
      const p = pi.pathOf[i];
      if (!isTable[p]) continue;
      if ((i & 16383) === 0) post({ ...base, stage: 'Writing rows', f: 0.5 + 0.5 * i / N });
      const t = T.get(p);
      let k = doc.parent[i];
      while (k > 0 && !(doc.type[k] === X.EL && isTable[pi.pathOf[k]])) k = doc.parent[k];
      const id = ++t.rows; rowIdOf[i] = id;
      const vals = new Array(t.cols.length).fill(null); let more = null;
      flattenRecord(i, (key, v) => {
        const ix = t.keyIdx.get(key);
        if (ix < t.cols.length) vals[ix] = vals[ix] === null ? v : vals[ix] + ' | ' + v;
        else { more = more || {}; more[key] = v; }
      });
      let txt = '';
      for (let j = 0; j < vals.length; j++) {
        const v = vals[j];
        if (v === null || v === '') continue;
        txt += (txt ? ' \u0001 ' : '') + v;
        const s = t.stats[j];
        s.filled++;
        if (v.length > s.maxLen) s.maxLen = v.length;
        if (NUM.test(v)) { s.numeric++; if (v.includes('.')) { s.decimal++; s.allInt = false; } else if (+v > s.intMax) s.intMax = +v; }
        else s.allInt = false;
        if (v.includes(' ')) s.spaced++;
        if (DATE.test(v)) s.datey++;
        if (!s.capped) { s.set.add(v); if (s.set.size > 400000) s.capped = true; }
      }
      const args = [id, k > 0 ? rowIdOf[k] : null, doc.start[i], doc.end[i], txt.toLowerCase(), ...vals];
      if (t.more) args.push(more ? JSON.stringify(more) : null);
      t.stmt.run(...args);
    }
    db.exec('COMMIT');
    for (const t of T.values()) {
      db.exec(`CREATE INDEX ${qi('ix_' + t.sql + '__parent')} ON ${qi(t.sql)} (_parent)`);
      insTable.run(t.sql, t.local, t.element, fi + 1, t.xpath, t.parentPath > 0 ? T.get(t.parentPath).sql : null, t.depth, t.rows, null, t.isRoot ? 1 : 0, tableOrd++, t.maxPer, t.checked);
      t.cols.forEach((c, j) => {
        const s = t.stats[j];
        insCol.run(t.sql, c, t.keys[j], j, s.filled, s.set.size, s.filled > 0 && s.numeric === s.filled ? 1 : 0,
          s.decimal > s.filled / 2 ? 1 : 0, s.filled > 0 && s.allInt ? 1 : 0, s.intMax, s.maxLen, s.spaced, s.datey > s.filled / 2 ? 1 : 0);
      });
      t.stats = null; t.stmt = null;
    }
    post({ ...base, stage: 'Done', f: 1 }, true);
  });

  post({ file: '', fileIndex: files.length, files: files.length, stage: 'Naming tables', f: 0 }, true);
  nameTables(db);
  post({ file: '', fileIndex: files.length, files: files.length, stage: 'Finding links between files', f: 0 }, true);
  computeLinks(db);
  applyDecisions(db, decisions);
  setMeta.run('seconds', String(Math.round((Date.now() - t0) / 100) / 10));
  const summary = {
    files: db.prepare('SELECT COUNT(*) n FROM _files').get().n,
    tables: db.prepare('SELECT COUNT(*) n FROM _tables').get().n,
    rows: db.prepare('SELECT SUM(rows) n FROM _tables').get().n,
    links: db.prepare("SELECT COUNT(*) n FROM _links WHERE status = 'active'").get().n,
    suggested: db.prepare("SELECT COUNT(*) n FROM _links WHERE status = 'suggested'").get().n,
  };
  db.close();
  for (const f of [dbPath, dbPath + '-journal', dbPath + '-wal', dbPath + '-shm']) fs.rmSync(f, { force: true });
  fs.renameSync(tmp, dbPath);
  return summary;
}

// readable labels, and the column that names a record ("INV-1037" rather than "#37")
function nameTables(db) {
  const tables = db.prepare('SELECT * FROM _tables ORDER BY ord').all();
  const byName = new Map(tables.map((t) => [t.name, t]));
  const files = new Map(db.prepare('SELECT id, name FROM _files').all().map((f) => [f.id, f.name]));
  const count = new Map();
  for (const t of tables) if (!t.is_root) count.set(t.label.toLowerCase(), (count.get(t.label.toLowerCase()) || 0) + 1);
  const upd = db.prepare('UPDATE _tables SET label = ?, title_col = ? WHERE name = ?');
  for (const t of tables) {
    let label = t.label;
    if (t.is_root) label = files.get(t.file_id);
    else if (count.get(t.label.toLowerCase()) > 1) {
      const p = byName.get(t.parent);
      label = t.label + ' (' + (p && !p.is_root ? X.localName(p.element) : files.get(t.file_id).replace(/\.[^.]+$/, '')) + ')';
    }
    const cols = db.prepare('SELECT * FROM _columns WHERE tbl = ? ORDER BY ord').all(t.name);
    const unique = (c) => c.filled >= 0.9 * t.rows && c.distinct_n === c.filled && c.max_len <= 80 && !c.decimal;
    const named = (c) => tokens(c.key).some((k) => /^(id|no|nr|num|number|code|ref|key|name|title)$/.test(k));
    const dense = (c) => c.all_int && c.int_max <= 3 * c.distinct_n + 10; // 1..n row numbers name nothing
    const own = (c) => tokens(t.element).some((k) => !STOP.has(k) && tokens(c.key).includes(k));
    let title = null, best = -1;
    for (const c of cols) {
      if (c.filled < 0.5 * t.rows || c.max_len > 80 || c.datey) continue;
      const s = (unique(c) ? 4 : 0) + (dense(c) ? 0 : 3) + (named(c) ? 2 : 0) + (own(c) ? 1 : 0);
      if (s > best) { best = s; title = c; }
    }
    upd.run(label, title ? title.col : null, t.name);
  }
}

// How well does a referencing column's name point at a table or key?
// Payment "InvoiceRef" -> table "Invoice" scores 1.
function nameSim(y, x, xTable) {
  const ty = tokens(y.key).filter((t) => !STOP.has(t));
  const te = tokens(X.localName(xTable.element)).filter((t) => !STOP.has(t));
  const tx = tokens(x.key).filter((t) => !STOP.has(t));
  if (te.length && te.every((t) => ty.includes(t) || ty.includes(t + 's'))) return 1;
  if (tx.length && tx.some((t) => ty.includes(t))) return 0.7;
  return 0;
}

// Suggest links: for each column, which key column in another table holds its values?
// A key column is unique in its table. A referencing column links to it when most of its
// distinct values are found there, exactly or after normalising case, spaces and dashes.
export function computeLinks(db) {
  const tables = db.prepare('SELECT * FROM _tables').all();
  const byName = new Map(tables.map((t) => [t.name, t]));
  const cols = db.prepare('SELECT * FROM _columns').all().filter((c) => !byName.get(c.tbl).is_root);
  const isKey = (c) => c.filled >= 2 && c.distinct_n >= 2 && c.distinct_n >= 0.98 * c.filled &&
    c.filled >= 0.5 * byName.get(c.tbl).rows && !c.decimal && !c.datey && c.max_len <= 64;
  const targets = cols.filter(isKey);
  for (const x of targets) {
    const vals = db.prepare(`SELECT ${qi(x.col)} v FROM ${qi(x.tbl)} WHERE ${qi(x.col)} IS NOT NULL AND ${qi(x.col)} <> ''`).all();
    x.exact = new Set(vals.map((r) => r.v));
    x.normSet = new Set(vals.map((r) => norm(r.v)).filter(Boolean));
    x.dense = !!x.all_int && x.int_max <= 3 * x.distinct_n + 10;
  }
  const found = [];
  for (const y of cols) {
    if (!y.filled || y.max_len > 64 || y.decimal || y.datey) continue;
    const sample = db.prepare(`SELECT DISTINCT ${qi(y.col)} v FROM ${qi(y.tbl)} WHERE ${qi(y.col)} IS NOT NULL AND ${qi(y.col)} <> '' LIMIT 3000`).all().map((r) => r.v);
    if (!sample.length) continue;
    let best = null;
    for (const x of targets) {
      if (x.tbl === y.tbl) continue;
      let hits = 0, normalized = 0, matchedVals = [];
      for (const v of sample) if (x.exact.has(v)) { hits++; if (matchedVals.length < 3) matchedVals.push(v); }
      let matched = hits / sample.length;
      if (matched < 0.5) {
        let h2 = 0; const mv = [];
        for (const v of sample) { const n = norm(v); if (n && x.normSet.has(n)) { h2++; if (mv.length < 3) mv.push(v); } }
        if (h2 / sample.length >= 0.5) { hits = h2; matched = h2 / sample.length; normalized = 1; matchedVals = mv; }
      }
      if (matched < 0.5 || hits < Math.min(3, sample.length)) continue;
      const sim = nameSim(y, x, byName.get(x.tbl));
      let keyLike = 1;
      if (x.dense && sim < 1) keyLike = 0.3;              // 1..n row numbers match anything numbered
      if (x.spaced > 0.5 * x.filled) keyLike *= 0.6;      // free text is rarely a key
      if (sample.length < 3 && sim < 1) keyLike *= 0.5;   // one or two values prove little
      const score = matched * (0.55 + 0.45 * sim) * keyLike * (normalized ? 0.9 : 1);
      if (!best || score > best.score) best = { y, x, score, matched, hits, sampled: sample.length, normalized, samples: matchedVals };
    }
    if (best && best.score >= 0.35) found.push(best);
  }
  // one link per pair of tables and columns, whichever direction scored higher
  const seen = new Map();
  for (const f of found) {
    const k = [f.y.tbl + '.' + f.y.col, f.x.tbl + '.' + f.x.col].sort().join('|');
    if (!seen.has(k) || seen.get(k).score < f.score) seen.set(k, f);
  }
  const ins = db.prepare('INSERT INTO _links (from_tbl, from_col, to_tbl, to_col, normalized, status, origin, score, matched, hits, sampled, samples) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  for (const f of [...seen.values()].sort((a, b) => b.score - a.score)) {
    const active = f.score >= 0.8 && f.matched >= 0.9;
    ins.run(f.y.tbl, f.y.col, f.x.tbl, f.x.col, f.normalized, active ? 'active' : 'suggested', 'auto', f.score, f.matched, f.hits, f.sampled, JSON.stringify(f.samples));
    if (active) ensureLinkIndexes(db, { from_tbl: f.y.tbl, from_col: f.y.col, to_tbl: f.x.tbl, to_col: f.x.col, normalized: f.normalized });
  }
}

// keep what the person decided about links when the folder is loaded again
function applyDecisions(db, decisions) {
  for (const d of decisions) {
    const cur = db.prepare('SELECT * FROM _links WHERE from_tbl = ? AND from_col = ? AND to_tbl = ? AND to_col = ?').get(d.from_tbl, d.from_col, d.to_tbl, d.to_col);
    const exists = db.prepare('SELECT 1 FROM _columns WHERE tbl = ? AND col = ?');
    if (!exists.get(d.from_tbl, d.from_col) || !exists.get(d.to_tbl, d.to_col)) continue;
    if (cur) db.prepare('UPDATE _links SET status = ?, normalized = ?, decided = 1 WHERE id = ?').run(d.status, d.normalized, cur.id);
    else db.prepare("INSERT INTO _links (from_tbl, from_col, to_tbl, to_col, normalized, status, origin, decided) VALUES (?,?,?,?,?,?,'user',1)").run(d.from_tbl, d.from_col, d.to_tbl, d.to_col, d.normalized, d.status);
    if (d.status === 'active') ensureLinkIndexes(db, d);
  }
}
