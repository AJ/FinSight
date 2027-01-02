/**
 * Generate six pages of 68 February purchases with ISO dates. The browser
 * test controls the model capacity and checks the actual request ranges.
 * Regenerate the checked-in fixture after changing the statement:
 *
 *   node tests/fixtures/scripts/generate_chunked_bank_pdf.mjs
 */
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'node:url';

const ROWS_PER_PAGE = 68; // pdfjs drops items outside the page box: 760 - 11*n must stay > 0

function pageLines(pageIndex) {
  const lines = ['ACME BANK - ACCOUNT STATEMENT (SYNTHETIC TEST DATA)', ''];
  const start = pageIndex * ROWS_PER_PAGE;
  for (let i = 0; i < ROWS_PER_PAGE; i++) {
    const n = start + i + 1;
    // Two genuine purchases share a merchant, date and amount. The bank
    // references and their positions on the statement remain distinct.
    const merchant = n === 3 ? 2 : n;
    const day = String((merchant % 28) + 1).padStart(2, '0');
    const amount = 100 + merchant;
    lines.push(`2025-02-${day} SYNTHETIC MERCHANT NUMBER ${merchant} PURCHASE REFERENCE ${1000 + n} AMOUNT ${amount}.00 DEBIT`);
  }
  lines.push('');
  return lines;
}

function escapePdfText(s) {
  return s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function contentStream(lines) {
  const body = lines
    .map((l) => `(${escapePdfText(l)}) Tj T*`)
    .join('\n');
  return `BT /F1 9 Tf 11 TL 30 760 Td\n${body}\nET`;
}

function buildPdf(pages) {
  const objects = [];
  // 1: catalog, 2: pages tree, 3: font, then per page: page obj + content obj
  const pageObjNums = pages.map((_, i) => 4 + i * 2);
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  pages.forEach((stream, i) => {
    const pageNum = 4 + i * 2;
    const contentNum = pageNum + 1;
    objects[pageNum] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ` +
      `/Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNum} 0 R >>`;
    objects[contentNum] = { stream: `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream` };
  });

  let pdf = '%PDF-1.4\n';
  const offsets = [];
  for (let i = 1; i < objects.length; i++) {
    offsets[i] = pdf.length;
    const obj = objects[i];
    pdf += `${i} 0 obj\n${typeof obj === 'string' ? obj : obj.stream}\nendobj\n`;
  }
  const xrefPos = pdf.length;
  const count = objects.length; // objects 1..count-1 (index 0 unused)
  pdf += `xref\n0 ${count}\n0000000000 65535 f \n`;
  for (let i = 1; i < count; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return pdf;
}

const streams = [0, 1, 2, 3, 4, 5].map((p) => contentStream(pageLines(p)));
const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bank_chunked.pdf');
fs.writeFileSync(out, buildPdf(streams), 'latin1');
console.log('wrote', out, fs.statSync(out).size, 'bytes');
