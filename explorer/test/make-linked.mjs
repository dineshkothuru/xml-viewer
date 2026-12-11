// Writes a synthetic folder of four linked XML files, shaped like real exports:
//   invoices.xml   Invoice (InvoiceNo, ContractRef, CostCentre) > Lines > Line > Taxes > Tax
//   payments.xml   Payment (InvoiceRef -> Invoice.InvoiceNo, 2% point at unknown invoices;
//                  every 10th also has AdjustsInvoice: a second lookup to Invoice)
//   contracts.xml  Contract (Id) > Terms > Term
//   budgets.xml    Budget (Code "cc007" while invoices say "CC-007": a normalised match;
//                  ContractId and CtNumber are two lookups that find the same Contract)
// Only invoice 5 has two <Discount>s (two others have one): Discount must still be a list.
// Every record also has a RowId 1..n and amounts that repeat across files, which must
// NOT be suggested as links.
// Run: node explorer/test/make-linked.mjs <folder> [scale]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function makeLinked(dir, scale = 1) {
  fs.mkdirSync(dir, { recursive: true });
  let seed = 11;
  const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % n; };
  const pad = (n, w) => String(n).padStart(w, '0');
  const nC = Math.round(300 * scale), nB = 40, nI = Math.round(3000 * scale);
  const CITIES = ['Hyderabad', 'Pune', 'Osaka', 'Leeds', 'Austin'];
  const head = '<?xml version="1.0" encoding="UTF-8"?>';
  const ct = (c) => `CT1-125-${2016 + (c % 9)}${pad(c, 7)}`; // a second unique number for each contract

  let s = [head + '<Contracts exported="2026-12-11">'];
  for (let c = 0; c < nC; c++) {
    s.push(`<Contract RowId="${c + 1}" Id="C-${2000 + c}" CtNumber="${ct(c)}"><Party>Party ${c} Ltd</Party><Start>2025-${pad(1 + rnd(12), 2)}-01</Start><Value>${rnd(900000)}.00</Value><Terms>`);
    for (let k = 0; k < 1 + rnd(3); k++) s.push(`<Term seq="${k + 1}"><Text>Net ${[15, 30, 45][rnd(3)]} days</Text></Term>`);
    s.push('</Terms></Contract>');
  }
  fs.writeFileSync(path.join(dir, 'contracts.xml'), s.join('') + '</Contracts>');

  s = [head + '<BudgetBook year="2026">'];
  for (let b = 0; b < nB; b++) s.push(`<Budget RowId="${b + 1}" Code="cc${pad(b, 3)}" ContractId="C-${2000 + ((b * 7) % nC)}" CtNumber="${ct((b * 7) % nC)}"><Owner>Dept ${b}</Owner><Limit>${rnd(5000000)}</Limit></Budget>`);
  fs.writeFileSync(path.join(dir, 'budgets.xml'), s.join('') + '</BudgetBook>');

  const amounts = [];
  s = [head + '<Invoices><Header><Company>Example &amp; Co</Company><Currency>INR</Currency></Header>'];
  for (let i = 0; i < nI; i++) {
    const amt = `${rnd(100000)}.${pad(rnd(100), 2)}`; amounts.push(amt);
    s.push(`<Invoice RowId="${i + 1}" InvoiceNo="INV-${1000 + i}" ContractRef="C-${2000 + rnd(nC)}" CostCentre="CC-${pad(rnd(nB), 3)}"><Date>2026-${pad(1 + rnd(12), 2)}-${pad(1 + rnd(28), 2)}</Date><Customer><Name>Customer ${rnd(900)}</Name><Address><City>${CITIES[rnd(5)]}</City><Pin>${500000 + rnd(999)}</Pin></Address></Customer><Amount>${amt}</Amount>${i === 5 ? '<Discount>10</Discount><Discount>5</Discount>' : i === 7 || i === 9 ? '<Discount>3</Discount>' : ''}<Lines>`);
    for (let l = 0; l < 1 + rnd(4); l++) {
      s.push(`<Line No="${l + 1}"><Sku>SKU-${rnd(500)}</Sku><Qty>${1 + rnd(9)}</Qty><Taxes>`);
      for (let t = 0; t < 1 + rnd(2); t++) s.push(`<Tax kind="${['CGST', 'SGST', 'IGST'][t]}"><Rate>${[5, 9, 18][rnd(3)]}</Rate></Tax>`);
      s.push('</Taxes></Line>');
    }
    s.push('</Lines></Invoice>');
  }
  fs.writeFileSync(path.join(dir, 'invoices.xml'), s.join('') + '</Invoices>');

  s = [head + '<Payments>'];
  let p = 0;
  for (let i = 0; i < nI; i++) {
    for (let k = 0; k < rnd(3); k++) {
      const ref = rnd(50) === 0 ? `INV-${900000 + p}` : `INV-${1000 + i}`;
      s.push(`<Payment RowId="${++p}"><InvoiceRef>${ref}</InvoiceRef>${p % 10 === 0 ? `<AdjustsInvoice>INV-${1000 + ((i * 7) % nI)}</AdjustsInvoice>` : ''}<PaidOn>2026-${pad(1 + rnd(12), 2)}-${pad(1 + rnd(28), 2)}</PaidOn><Amount>${amounts[i]}</Amount><Method>${['UPI', 'NEFT', 'Cheque'][rnd(3)]}</Method></Payment>`);
    }
  }
  fs.writeFileSync(path.join(dir, 'payments.xml'), s.join('') + '</Payments>');
  return { contracts: nC, budgets: nB, invoices: nI, payments: p };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = process.argv[2];
  if (!out) { console.error('usage: node explorer/test/make-linked.mjs <folder> [scale]'); process.exit(1); }
  console.log(makeLinked(out, Number(process.argv[3] || 1)));
}
