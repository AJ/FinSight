import { amountGlyphRepair, repairCurrencyEncoding } from '@/lib/utils/pdfCurrencyNormalizer';
import type { StatementTableInfo } from './extraction/extractionTypes';
import { parseMonetaryCell } from './monetaryCell';

// Preserve printed currency signs such as ₨ that compatibility normalization
// would otherwise expand into letters. Retain joiners and combining marks.
function cleanLine(line: string): string {
  return repairCurrencyEncoding(line)
    .replace(/[^\p{Sc}]+/gu, part => part.normalize('NFKC'))
    .replace(/[\p{Cc}\uFEFF]/gu, character => character === '\t' ? ' ' : '')
    .replace(/(?<!\|)\|(?!\|)/g, ' ')
    .replace(/ +/g, ' ').trim();
}

// All repairs here are confined to a single line. A separator or a trailing
// dash must never absorb the date at the start of the next transaction.
function fixBrokenNumbers(line: string): string {
  return line
    .replace(/(?<=\d) *, *(?=\d)/g, ',')
    .replace(/(?<=\d) *\. *(?=\d{2,3}(?!\d))/g, '.')
    .replace(/(?<![\d-])(?<!\d )- +(?=\d)/g, '-');
}

function repairTableCells(lines: string[], tables: readonly StatementTableInfo[]) {
  // Use the original geometry indexes before blank lines are collapsed.
  // A stale or overlapping assignment cannot safely identify an amount.
  const seen = new Set<number>();
  const ambiguous = new Set<number>();
  for (const table of tables) {
    for (const index of [table.headerLineIndex, ...table.dataRowLineIndexes]) {
      if (seen.has(index)) ambiguous.add(index);
      seen.add(index);
    }
  }
  for (const { headerLineIndex, columns, dataRowLineIndexes } of tables) {
    if (!columns.length || ambiguous.has(headerLineIndex)) continue;
    const header = lines[headerLineIndex]?.split('||');
    if (!header || header.length !== columns.length ||
      columns.some((column, i) => cleanLine(column.headerText) !== header[i].trim())) continue;

    const repairs = columns.map(({ type }, index) =>
      ['amount', 'debit', 'credit', 'balance'].includes(type) ? amountGlyphRepair(header[index]) : undefined);
    if (!repairs.some(Boolean)) continue;
    for (const index of dataRowLineIndexes) {
      if (index <= headerLineIndex || ambiguous.has(index) || !lines[index]) continue;
      const cells = lines[index].split('||');
      if (cells.length !== columns.length) continue;
      lines[index] = cells.map((cell, i) => repairs[i]?.(cell) ?? cell).join('||');
    }
  }
}

/** Keep the original row indexes for header alignment and source verification. */
export function normalizeStatementWithLineMap(raw: string, tables: readonly StatementTableInfo[] = []): {
  text: string;
  lineMap: Array<number | null>;
} {
  const lines = raw.split(/\r\n?|\n/).map(line => fixBrokenNumbers(cleanLine(line)));
  if (tables.length) repairTableCells(lines, tables);
  const output: string[] = [];
  const lineMap: Array<number | null> = lines.map(() => null);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!line) {
      if (output.length && output[output.length - 1] !== '') output.push('');
      continue;
    }
    lineMap[index] = output.length;
    output.push(line);
  }
  if (output[output.length - 1] === '') output.pop();
  return { text: output.join('\n'), lineMap };
}

/** Only plain, unstructured text can have a number broken across physical rows. */
export function normalizeStatementText(raw: string): string {
  const text = raw.split(/\r\n?|\n/).map(line => fixBrokenNumbers(cleanLine(line))).join('\n');
  // Require a full continuation line and a valid amount, e.g. "1,\n299.00".
  // Do not cross an empty line, a page break, a date or a transaction row.
  return text.replace(/(?<![\d.,])(\d[\d.,]*[,.])\n(\d{2,3}(?:\.\d{1,3})?)$/gm,
    (original, left: string, right: string) => {
      const joined = left + right;
      return parseMonetaryCell(joined).kind === 'value' ? joined : original;
    }).replace(/\n{3,}/g, '\n\n').trim();
}
