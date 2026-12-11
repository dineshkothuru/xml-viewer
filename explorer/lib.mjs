// Shared helpers for the XML Explorer server and loader.
// The XML parser is the same one the single-page viewer uses: it is read from
// ../index.html so both tools always parse files the same way.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');
export const SCHEMA_VERSION = 2; // 2: lists decided by the most per single parent

function loadCore() {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const src = /<script id="core">([\s\S]*?)<\/script>/.exec(html)[1];
  const g = {};
  new Function('window', src)(g);
  return g.XCore;
}
export const X = loadCore();

export function run(gen, onProgress) {
  let r;
  while (!(r = gen.next()).done) if (onProgress) onProgress(r.value);
  return r.value;
}

export function sniffEncoding(b) {
  if (b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) return 'utf-8';
  if (b[0] === 0xFF && b[1] === 0xFE) return 'utf-16le';
  if (b[0] === 0xFE && b[1] === 0xFF) return 'utf-16be';
  if (b[0] === 0x3C && b[1] === 0x00) return 'utf-16le';
  if (b[0] === 0x00 && b[1] === 0x3C) return 'utf-16be';
  const head = Buffer.from(b.subarray(0, 2048)).toString('latin1');
  const m = /^\s*<\?xml[^>]*encoding\s*=\s*["']([A-Za-z0-9._:-]+)["']/.exec(head);
  if (m) { try { new TextDecoder(m[1]); return m[1].toLowerCase(); } catch { /* unknown label */ } }
  return 'utf-8';
}
export function decodeFile(file) {
  const buf = fs.readFileSync(file);
  const enc = sniffEncoding(buf);
  return { text: new TextDecoder(enc).decode(buf), enc };
}

// SQL identifier quoting; names are also checked against the catalogue before use
export const qi = (s) => '"' + String(s).replace(/"/g, '""') + '"';

// "INV-001037", "inv 1037" and "Inv1037" compare equal once normalised
export function norm(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).toLowerCase().replace(/[^a-z0-9]/g, '').replace(/^0+(?=.)/, '');
  return s || null;
}
export function sqlName(s) {
  return String(s).replace(/^@/, '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'col';
}
// "InvoiceRef" -> ["invoice", "ref"], "customer/@code" -> ["customer", "code"]
export function tokens(s) {
  return String(s).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}
export const STOP = new Set(['id', 'no', 'nr', 'num', 'number', 'ref', 'reference', 'code', 'key', 'fk', 'pk', 'x', 'the', 'of', 'value', 'text']);
