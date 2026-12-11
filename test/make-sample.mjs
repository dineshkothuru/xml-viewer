// Builds a synthetic, unformatted (single line) XML file for testing.
// Run: node test/make-sample.mjs <out-file> [size-in-MB]
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const CITIES = ['Hyderabad', 'Pune', 'Chennai', 'Austin', 'Leeds', 'Lyon', 'Osaka', 'Perth'];
const STATUS = ['paid', 'open', 'overdue', 'void'];

export function makeSample(targetChars) {
  const parts = ['<?xml version="1.0" encoding="UTF-8"?><!-- synthetic test data --><ledger xmlns:x="urn:example" generated="2026-12-11"><header><company>Example &amp; Co</company><currency>INR</currency></header><invoices>'];
  let size = parts[0].length, i = 0, seed = 7;
  const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % n; };
  while (size < targetChars) {
    i++;
    const lines = 1 + rnd(4);
    let s = `<invoice id="INV-${i}" status="${STATUS[rnd(4)]}" x:batch="${rnd(90)}"><date>2026-${String(1 + rnd(12)).padStart(2, '0')}-${String(1 + rnd(28)).padStart(2, '0')}</date><customer code="C${rnd(5000)}"><name>Customer ${rnd(5000)} &amp; Sons</name><city>${CITIES[rnd(8)]}</city></customer><amount>${rnd(100000)}.${String(rnd(100)).padStart(2, '0')}</amount><lines>`;
    for (let l = 0; l < lines; l++) s += `<line no="${l + 1}"><sku>SKU-${rnd(900)}</sku><qty>${1 + rnd(9)}</qty><note><![CDATA[size < 10 & "fragile"]]></note></line>`;
    s += '</lines></invoice>';
    parts.push(s); size += s.length;
  }
  parts.push('</invoices></ledger>');
  return parts.join('');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = process.argv[2];
  if (!out) { console.error('usage: node test/make-sample.mjs <out-file> [size-in-MB]'); process.exit(1); }
  const mb = Number(process.argv[3] || 63);
  fs.writeFileSync(out, makeSample(mb * 1024 * 1024));
  console.log(`wrote ${out} (${(fs.statSync(out).size / 1048576).toFixed(1)} MB)`);
}
