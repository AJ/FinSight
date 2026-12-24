import { currencyScale, minorUnits } from '@/lib/currencyPrecision';
import Papa from 'papaparse';
import { parseMonetaryCell } from '@/lib/parsers/monetaryCell';
import { matchConcept } from '@/lib/parsers/extraction/headerSynonyms';

//
// TYPES
//

export interface StructuredRow {
  readonly rowIndex: number;
  readonly sourceLine?: number;
  readonly cells: Record<string, string>;
  readonly positionalCells: readonly { header: string | undefined; value: string | undefined }[];
  readonly raw: string;
}

export interface StructuredParseResult {
  readonly headers: string[];
  readonly rows: StructuredRow[];
  readonly delimiter: string;
}

//
// COLUMN NAME NORMALIZATION
//

const HEADER_PATTERNS: Array<{ canonical: string; pattern: RegExp }> = [
  { canonical: 'date', pattern: /^(date|txn[\s._-]?date|transaction[\s._-]?date|value[\s._-]?date|dt)$/i },
  { canonical: 'description', pattern: /^(description|narration|particulars|details|remarks)$/i },
  { canonical: 'debit', pattern: /^(debit|withdrawal|dr|debit[\s(].*|withdrawal[\s(].*)$/i },
  { canonical: 'credit', pattern: /^(credit|deposit|cr|credit[\s(].*|deposit[\s(].*)$/i },
  { canonical: 'amount', pattern: /^(amount|amt|amount[\s(].*)$/i },
  { canonical: 'balance', pattern: /^(balance|bal|closing[\s._-]?balance|balance[\s(].*)$/i },
  { canonical: 'ref', pattern: /^(ref|chq|cheque|ref[\s._-]?no|chq[\s._-]?no)$/i },
];

const HEADER_KEYWORDS = new Set(['date', 'description', 'debit', 'credit', 'amount', 'balance']);

function normalizeColumnName(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  const concept = matchConcept(trimmed);
  if (concept === 'type') return 'type';
  for (const { canonical, pattern } of HEADER_PATTERNS) {
    if (pattern.test(trimmed)) return canonical;
  }
  // Use the same vocabulary as PDF column detection for compound headings.
  return concept === 'reference' ? 'ref' : concept;
}

function columnKey(header: string): string {
  const normalized = normalizeColumnName(header);
  const label = header.trim().toLowerCase();
  // Header detection can recognize a phrase containing "amount", but the
  // phrase alone does not establish that it is the transaction amount.
  if (/^(?:billed amount|amount billed|amount \([a-z]{3}\))$/.test(label)) return 'amount';
  if (normalized === 'amount' && !/^(?:amounts?|amt)$/.test(label)) return label;
  return normalized ?? label;
}

//
// DELIMITER DETECTION
//

function countDelimiter(text: string, delimiter: string): number {
  if (delimiter === '||') {
    let count = 0;
    let idx = 0;
    while ((idx = text.indexOf('||', idx)) !== -1) {
      count++;
      idx += 2;
    }
    return count;
  }
  return text.split(delimiter).length - 1;
}

function detectDelimiter(lines: string[]): { delimiter: string; consistency: number } | null {
  // Minimum lines with delimiter to consider it valid.
  // || is unambiguous (never appears in natural text), so 1 line suffices.
  // Comma and tab need ≥3 lines to avoid false positives from prose text.
  const MIN_LINES: Record<string, number> = { '||': 1, ',': 3, '\t': 3 };
  const candidates = ['||', ',', '\t'];
  let best: { delimiter: string; consistency: number } | null = null;

  for (const delimiter of candidates) {
    const counts = lines
      .map(line => countDelimiter(line, delimiter))
      .filter(c => c > 0);

    if (counts.length < (MIN_LINES[delimiter] ?? 3)) continue;

    const mean = counts.reduce((a, b) => a + b, 0) / counts.length;
    if (mean < 2) continue;

    const variance = counts.reduce((s, c) => s + Math.pow(c - mean, 2), 0) / counts.length;
    const stdDev = Math.sqrt(variance);
    const consistency = mean > 0 ? 1 - stdDev / mean : 0;

    if (!best || consistency > best.consistency) {
      best = { delimiter, consistency };
    }
  }

  return best;
}

//
// CSV PARSING
//

function parseCsvText(text: string): string[][] {
  return Papa.parse<string[]>(text, { header: false, skipEmptyLines: true }).data;
}

//
// HEADER DETECTION
//

function isHeaderRow(cells: string[]): boolean {
  const normalized = cells
    .map(c => normalizeColumnName(c))
    .filter((c): c is string => c !== null);
  const uniqueKeywords = new Set(normalized.filter(c => HEADER_KEYWORDS.has(c)));
  return uniqueKeywords.size >= 3;
}

//
// PUBLIC ENTRY
//

export function parseStructuredRows(rawText: string): StructuredParseResult | null {
  const lines = rawText
    .split('\n')
    .filter(l => l.trim() && !l.trim().startsWith('--- PAGE BREAK'));

  if (lines.length < 2) return null;

  const detected = detectDelimiter(lines);
  if (!detected || detected.consistency < 0.5) return null;

  // Delimited PDF rows use physical lines. Comma CSV records can span lines.
  const parsedLines = detected.delimiter === ','
    ? parseCsvText(rawText).map(cells => ({ cells, sourceLine: undefined }))
    : rawText.split('\n').flatMap((line, index) =>
      line.trim().startsWith('--- PAGE BREAK')
        ? []
        : [{ cells: line.split(detected.delimiter), sourceLine: index + 1 }]);
  const records = parsedLines.filter(({ cells }) => cells.some(c => c.trim()));

  let headerIdx = -1;
  let canonicalHeaders: string[] = [];
  let sourceHeaders: string[] = [];

  for (let i = 0; i < records.length; i++) {
    if (isHeaderRow(records[i].cells)) {
      headerIdx = i;
      sourceHeaders = records[i].cells;
      canonicalHeaders = sourceHeaders.map(columnKey);
      break;
    }
  }

  if (headerIdx === -1) return null;

  const dataRows = records.slice(headerIdx + 1);

  if (dataRows.length < 1) return null;

  const rows: StructuredRow[] = [];
  let activeHeaders = canonicalHeaders;
  let activeSourceHeaders = sourceHeaders;
  dataRows.forEach(({ cells, sourceLine }, idx) => {
    if (isHeaderRow(cells)) {
      activeSourceHeaders = cells;
      activeHeaders = cells.map(columnKey);
      return;
    }
    const cellMap: Record<string, string> = {};
    for (let ci = 0; ci < activeHeaders.length; ci++) {
      const key = activeHeaders[ci];
      if (activeHeaders.indexOf(key) === activeHeaders.lastIndexOf(key)) {
        cellMap[key] = (cells[ci] ?? '').trim();
      }
    }
    rows.push({
      rowIndex: idx,
      ...(sourceLine === undefined ? {} : { sourceLine }),
      cells: cellMap,
      positionalCells: Array.from({ length: Math.max(cells.length, activeSourceHeaders.length) },
        (_, index) => ({ header: activeSourceHeaders[index], value: cells[index] })),
      raw: cells.join(detected.delimiter === '||' ? '||' : detected.delimiter),
    });
  });

  return { headers: canonicalHeaders, rows, delimiter: detected.delimiter };
}

//
// CELL VALUE UTILITIES
//

export function parseCellAmount(value: string): number {
  const parsed = parseMonetaryCell(value.trim().replace(/\s*(?:cr|dr|credit|debit)$/i, ''));
  return parsed.kind === 'value' ? parsed.value : NaN;
}

export function exactAmount(value: number, expected: number, code: string): boolean {
  if (!Number.isFinite(value) || Math.abs(value) !== expected) return false;
  const scale = currencyScale(code);
  return minorUnits(expected, scale) / scale === expected;
}

export function determineTypeFromColumns(
  cells: Record<string, string>, amount: number, code = 'INR',
): 'debit' | 'credit' | 'conflict' | null {
  const directions = new Set<'debit' | 'credit'>();
  for (const key of ['debit', 'credit', 'amount'] as const) {
    const raw = cells[key]?.trim();
    if (!raw || !exactAmount(parseCellAmount(raw), amount, code)) continue;
    if (key !== 'amount') directions.add(key);
    if (/^(?:-|\()|(?:dr|debit)$/i.test(raw)) directions.add('debit');
    if (/^\+|(?:cr|credit)$/i.test(raw)) directions.add('credit');
  }
  const marker = cells.type?.trim();
  if (/^(cr|credit)$/i.test(marker)) directions.add('credit');
  if (/^(dr|debit)$/i.test(marker)) directions.add('debit');
  return directions.size > 1 ? 'conflict' : directions.values().next().value ?? null;
}
