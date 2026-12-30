import type { ExtractedTransaction } from '@/types/extractedTransaction';
import type { ExtractionFailure } from './contracts';
import { scanDateTokens, parseDate, extractAllDatesFromText, identifyStatementDateOrder, type StatementDateOrderEvidence } from './dateParser';
import { exactAmount, parseCellAmount, parseStructuredRows, type StructuredRow } from '@/lib/verification/structuredRowParser';

/** Transient extraction evidence only; raw text must not enter review storage. */
export interface ReportedTransactionOmission {
  reason: string;
  rawText: string;
  sourceLine?: number;
  invalidReference?: true;
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const normalized = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase();

export function readTransactionOmissions(debug: unknown): {
  omissions: ReportedTransactionOmission[]; warnings: string[];
} {
  if (debug === undefined || debug === null) return { omissions: [], warnings: [] };
  const warning = 'Extraction omission metadata was malformed; it cannot establish whether all transactions were extracted.';
  if (!record(debug)) return { omissions: [], warnings: [warning] };
  if (debug.droppedTransactions === undefined) return { omissions: [], warnings: [] };
  if (!Array.isArray(debug.droppedTransactions)) return { omissions: [], warnings: [warning] };
  const omissions: ReportedTransactionOmission[] = [];
  const warnings: string[] = [];
  for (const entry of debug.droppedTransactions) {
    if (!record(entry) || typeof entry.reason !== 'string' || !entry.reason.trim()
      || typeof entry.rawText !== 'string' || !entry.rawText.trim()) {
      warnings.push(warning);
      continue;
    }
    const line = entry.sourceLine;
    const invalid = line !== undefined && (!Number.isSafeInteger(line) || Number(line) <= 0);
    if (invalid) warnings.push(warning);
    omissions.push({ reason: entry.reason.trim().slice(0, 300), rawText: entry.rawText,
      ...(invalid ? { invalidReference: true } : typeof line === 'number' ? { sourceLine: line } : {}) });
  }
  return { omissions, warnings: [...new Set(warnings)] };
}

interface SourceRow { text: string; line: number; structured?: StructuredRow }

function splitReference(text: string) {
  const prefix = /^(\d+)\|\|/.exec(text.trimStart());
  return { line: prefix ? Number(prefix[1]) : undefined, body: text.trimStart().slice(prefix?.[0].length ?? 0) };
}

// Only decode complete indexed rows produced by formatCreditCardTransactionInput.
// Use the statement's cells for verification, never values copied out of the model reply.
function sourceCells(body: string): string {
  if (!body.startsWith('[1] "')) return body;
  const cells: string[] = [];
  for (const part of body.split('||')) {
    const prefix = '[' + (cells.length + 1) + '] ';
    if (!part.startsWith(prefix)) return '';
    try {
      const value: unknown = JSON.parse(part.slice(prefix.length));
      if (typeof value !== 'string') return '';
      cells.push(value);
    } catch { return ''; }
  }
  return cells.join('||');
}

function descriptionMatch(text: string, description: string) {
  const term = normalized(description);
  if (!term || !/\p{L}/u.test(term)) return null;
  const literal = term.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
  return new RegExp('(?<![\\p{L}\\p{M}\\p{N}_])' + literal + '(?![\\p{L}\\p{M}\\p{N}_])', 'u')
    .exec(normalized(text));
}

function amountMatches(amount: number, row: ExtractedTransaction) {
  const code = row.localCurrency?.trim();
  return code && /^[a-z]{3}$/i.test(code)
    ? exactAmount(amount, row.amount, code)
    : Number.isFinite(amount) && Math.abs(amount) === row.amount;
}

function recovered(match: SourceRow, row: ExtractedTransaction, order: StatementDateOrderEvidence): boolean {
  const cells = match.structured?.cells;
  const printed = cells ? cells.date : match.text;
  if (!printed) return false;
  const tokens = [...scanDateTokens(printed)];
  if (tokens.length !== 1) return false;
  const [token] = tokens;
  const [date] = extractAllDatesFromText(token.text, order);
  const expected = parseDate(row.date);
  if (!date || !expected || date.getFullYear() !== expected.getFullYear()
    || date.getMonth() !== expected.getMonth() || date.getDate() !== expected.getDate()) return false;

  if (cells) {
    // A shifted table or duplicate heading cannot establish column ownership.
    if (match.structured?.positionalCells.some(cell => cell.header === undefined || cell.value === undefined)
      || !cells.description || !descriptionMatch(cells.description, row.description)) return false;
    const values = [cells.amount, cells.debit, cells.credit].filter(value => value && !/^(?:--?|0+(?:\.0+)?)$/.test(value));
    return values.length === 1 && amountMatches(parseCellAmount(values[0]), row);
  }

  // Without reliable headings, discount the date and complete merchant words
  // before counting numbers. A reference or balance makes the amount ambiguous.
  const rest = normalized(printed.slice(0, token.start) + ' ' + printed.slice(token.end));
  const name = descriptionMatch(rest, row.description);
  if (!name) return false;
  const remaining = rest.slice(0, name.index) + ' ' + rest.slice(name.index + name[0].length);
  const values = remaining.split(/[\s|]+/).map(parseCellAmount).filter(Number.isFinite);
  return values.length === 1 && amountMatches(values[0], row);
}

export function unresolvedTransactionOmissions(
  omissions: ReportedTransactionOmission[], rows: ExtractedTransaction[], sourceText: string,
  evidence?: StatementDateOrderEvidence,
): ExtractionFailure[] {
  if (omissions.length === 0) return [];
  const source = sourceText.split('\n').map(splitReference);
  const lines = source.map(({ body }) => sourceCells(body));
  const plain = lines.join('\n');
  const order = evidence ?? identifyStatementDateOrder(plain);
  const table = plain.includes('||') ? parseStructuredRows(plain) : null;
  const structured = new Map(table?.delimiter === '||' ? table.rows.map(row => [row.sourceLine, row]) : []);
  const sourceRows = new Map<string, SourceRow[]>();
  source.forEach(({ line, body }, index) => {
    const text = lines[index];
    // PDF layout may pad a whole line of prose with empty cells. With only
    // one populated cell there are no column positions to use as evidence.
    const hasColumns = text.split('||').filter(cell => cell.trim()).length > 1;
    const row = { text, line: line ?? index + 1, structured: hasColumns ? structured.get(index + 1) : undefined };
    for (const key of new Set([normalized(body), normalized(text)])) {
      if (!key) continue;
      const matches = sourceRows.get(key) ?? [];
      matches.push(row);
      sourceRows.set(key, matches);
    }
  });
  const extractedRows = new Map<number, ExtractedTransaction[]>();
  for (const row of rows) {
    if (row.sourceLine === undefined) continue;
    const matches = extractedRows.get(row.sourceLine) ?? [];
    matches.push(row);
    extractedRows.set(row.sourceLine, matches);
  }
  const failures = new Map<string, ExtractionFailure>();
  for (const omission of omissions) {
    const echo = splitReference(omission.rawText);
    const matches = sourceRows.get(normalized(echo.body)) ?? [];
    const match = matches.length === 1 ? matches[0] : undefined;
    const consistent = match && !omission.invalidReference
      && (echo.line === undefined || echo.line === match.line)
      && (omission.sourceLine === undefined || omission.sourceLine === match.line);
    const candidates = match && extractedRows.get(match.line);
    if (consistent && candidates?.length === 1 && recovered(match, candidates[0], order)) continue;
    const line = match?.line;
    const location = line === undefined ? 'PDF transaction extraction' : `PDF source line ${line}`;
    // Distinct same-location/reason reports are not an exact missing-row count.
    const key = JSON.stringify([normalized(echo.body), omission.reason]);
    failures.set(key, { location, reason: `Model reported a transaction it could not extract: ${omission.reason}` });
  }
  return [...failures.values()];
}
