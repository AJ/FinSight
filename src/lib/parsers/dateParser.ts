/**
 * Universal date parser that handles dozens of date formats from banks around the world.
 * Returns a Date object or null if the string cannot be parsed.
 */

import { calendarDateKey } from '@/lib/dateFormatter';

const MONTH_MAP: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

interface DateParts { day: number; month: number; year: number }
interface DatePattern {
  regex: RegExp;
  extract: (m: RegExpMatchArray, order: 'DMY' | 'MDY') => DateParts;
}

const NUMERIC_DAY_MONTH_PATTERN = /^(\d{1,2})(?:[-/]|[ \t]+)(\d{1,2})(?:[-/]|[ \t]+)(\d{4}|\d{2})$/;
const YEAR_FIRST_NUMERIC_PATTERN = /^(\d{4})(?:[-/.]|[ \t]+)(\d{1,2})(?:[-/.]|[ \t]+)(\d{1,2})$/;
const DOTTED_NUMERIC_PATTERN = /^(\d{1,2})\.(\d{1,2})\.(\d{4}|\d{2})$/;
const COMPACT_YEAR_FIRST_PATTERN = /^(\d{4})(\d{2})(\d{2})$/;

// These complete-date definitions also supply the source-token scanner.
const DATE_PATTERNS: DatePattern[] = [
  {
    regex: YEAR_FIRST_NUMERIC_PATTERN,
    extract: m => ({ year: +m[1], month: +m[2] - 1, day: +m[3] }),
  },
  {
    regex: /^(\d{4})[-/. \t]+([A-Za-z]{3,9})[-/. \t]+(\d{1,2})$/,
    extract: m => ({ year: +m[1], month: MONTH_MAP[m[2].toLowerCase()], day: +m[3] }),
  },
  {
    regex: /^(\d{1,2})(?:st|nd|rd|th)?[-/. \t]+([A-Za-z]{3,9})[-/. \t,]*(\d{4}|\d{2})$/i,
    extract: m => ({ day: +m[1], month: MONTH_MAP[m[2].toLowerCase()], year: expandYear(m[3]) }),
  },
  {
    regex: /^([A-Za-z]{3,9})[-/. \t]+(\d{1,2})(?:st|nd|rd|th)?[-/. \t,]+(\d{4}|\d{2})$/i,
    extract: m => ({ month: MONTH_MAP[m[1].toLowerCase()], day: +m[2], year: expandYear(m[3]) }),
  },
  ...[NUMERIC_DAY_MONTH_PATTERN, DOTTED_NUMERIC_PATTERN].map((regex): DatePattern => ({
    regex,
    extract: (m, order) => {
      const a = +m[1], b = +m[2];
      const monthFirst = b > 12 && a <= 12 || a <= 12 && b <= 12 && order === 'MDY';
      return { day: monthFirst ? b : a, month: (monthFirst ? a : b) - 1, year: expandYear(m[3]) };
    },
  })),
  {
    regex: COMPACT_YEAR_FIRST_PATTERN,
    extract: m => ({ year: +m[1], month: +m[2] - 1, day: +m[3] }),
  },
];

function expandYear(text: string): number {
  const year = Number(text);
  return text.length === 4 ? year : year < 50 ? 2000 + year : 1900 + year;
}

function calendarDate({ day, month, year }: DateParts): Date | null {
  if (![day, month, year].every(Number.isInteger) || month < 0 || month > 11 ||
      day < 1 || day > 31 || year < 1990 || year > 2100) return null;
  const date = new Date(year, month, day);
  return date.getFullYear() === year && date.getMonth() === month && date.getDate() === day ? date : null;
}

const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:Z|[+-](\d{2}):?(\d{2}))?$/i;

function parseTimestamp(match: RegExpMatchArray): Date | null {
  if (!calendarDate({ year: +match[1], month: +match[2] - 1, day: +match[3] })) return null;
  const hour = +match[4], minute = +match[5], second = +(match[6] ?? 0);
  if (hour > 24 || minute > 59 || second > 59 ||
      hour === 24 && (minute !== 0 || second !== 0 || Number(match[7] ?? 0) !== 0) ||
      +(match[8] ?? 0) > 23 || +(match[9] ?? 0) > 59) return null;
  // Never use string conversion to discover formats: only validated standard ISO reaches here.
  const date = new Date(match[0].toUpperCase());
  return Number.isFinite(date.getTime()) ? date : null;
}

/** Parse an explicit complete date. Unrecognized input is not guessed. */
export function parseDate(raw: string, preferredOrder: 'DMY' | 'MDY' = 'DMY'): Date | null {
  if (!raw) return null;
  let cleaned = raw.trim();
  const timestamp = cleaned.match(ISO_TIMESTAMP);
  if (timestamp) return parseTimestamp(timestamp);
  cleaned = cleaned.replace(/^(?:Mon(?:day)?|Tue(?:s(?:day)?)?|Wed(?:nesday)?|Thu(?:rs(?:day)?)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?)\b[,.]?\s*/i, '');
  // Printed non-ISO rows keep calendar-day semantics, without accepting arbitrary trailing prose.
  const clock = cleaned.match(/\s+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(AM|PM)?(?:\s*(?:IST|(?:GMT|UTC)(?:[+-](\d{2}):?(\d{2}))?|[+-](\d{2}):?(\d{2})))?$/i);
  if (clock) {
    const zoneHour = Number(clock[5] ?? clock[7] ?? 0);
    const zoneMinute = Number(clock[6] ?? clock[8] ?? 0);
    if (+clock[1] > (clock[4] ? 12 : 23) || clock[4] && +clock[1] < 1 ||
        +clock[2] > 59 || +(clock[3] ?? 0) > 59 || zoneHour > 23 || zoneMinute > 59) return null;
    cleaned = cleaned.slice(0, clock.index).trimEnd();
  }
  for (const pattern of DATE_PATTERNS) {
    const match = cleaned.match(pattern.regex);
    if (match) return calendarDate(pattern.extract(match, preferredOrder));
  }
  return null;
}

// Use the field grammar for embedded dates. Try every start position, including
// the date after a row number or a time. A rejected match cannot hide it.
const monthNames = Object.keys(MONTH_MAP).sort((a, b) => b.length - a.length).join('|');
const tokenSource = [ISO_TIMESTAMP, ...DATE_PATTERNS.map(p => p.regex)]
  .map(pattern => pattern.source.slice(1, -1).replace(/\[A-Za-z\]\{3,9\}/g, '(?:' + monthNames + ')'))
  .join('|');
const tokenStart = new RegExp('(?=(' + tokenSource + '))', 'gi');
const identifier = /[\p{L}\p{N}_]/u;

interface DateToken { start: number; end: number; text: string }

export interface AmbiguousNumericDateToken extends DateToken {
  dmy: string;
  mdy: string;
}

export function* scanDateTokens(text: string): Generator<DateToken> {
  let through = 0;
  for (const match of text.matchAll(tokenStart)) {
    const start = match.index;
    if (start < through || identifier.test(text[start - 1] ?? '')) continue;
    const value = match[1];
    const end = start + value.length;
    if (identifier.test(text[end] ?? '')) continue;
    // In "1 15 07 2025", the first three numbers also resemble a short
    // date. Prefer the adjacent full year over making 07 the year 2007.
    const spaced = value.match(/^\d+[ \t]+(\d{1,2}[ \t]+\d{1,2})$/);
    if (spaced) {
      const trailingYear = text.slice(end).match(/^[ \t]+(\d{4})\b/);
      if (trailingYear && parseDate(spaced[1] + ' ' + trailingYear[1])) continue;
    }
    if (/[-/.]/.test(text[start - 1] ?? '') && identifier.test(text[start - 2] ?? '')) continue;

    // An attached hyphen is a range only if both endpoints are complete.
    // Read the neighbour directly instead of searching all dates in the file.
    if (/[-/.]/.test(text[end] ?? '') && identifier.test(text[end + 1] ?? '')) {
      if (text[end] !== '-' || !parseDate(value)) continue;
      const next = rangeEnd(text, end + 1);
      if (!next) continue;
      yield { start, end, text: value };
      yield next;
      through = next.end;
      continue;
    }
    through = end;
    yield { start, end, text: value };
  }
}

const endpoint = new RegExp(tokenSource, 'iy');
function rangeEnd(text: string, start: number): DateToken | undefined {
  endpoint.lastIndex = start;
  const value = endpoint.exec(text)?.[0];
  if (!value || !parseDate(value)) return;
  const end = start + value.length;
  if (identifier.test(text[end] ?? '') ||
      (/[-/.]/.test(text[end] ?? '') && identifier.test(text[end + 1] ?? ''))) return;
  return { start, end, text: value };
}

/** Identify complete numeric dates with two valid readings while retaining their source positions. */
export function findAmbiguousNumericDateTokens(text: string): AmbiguousNumericDateToken[] {
  const results: AmbiguousNumericDateToken[] = [];
  for (const token of scanDateTokens(text)) {
    if (!NUMERIC_DAY_MONTH_PATTERN.test(token.text)) continue;
    const dmy = parseDate(token.text, 'DMY');
    const mdy = parseDate(token.text, 'MDY');
    if (dmy && mdy && dmy.getTime() !== mdy.getTime()) {
      results.push({ ...token, dmy: calendarDateKey(dmy), mdy: calendarDateKey(mdy) });
    }
  }
  return results;
}

export function extractDateFromText(text: string): Date | null {
  if (!text) return null;
  const direct = parseDate(text);
  if (direct) return direct;
  for (const token of scanDateTokens(text)) {
    const date = parseDate(token.text);
    if (date) return date;
  }
  return null;
}

/** Pass statement evidence when a match must be independently supported.
 * Plain order arguments remain available for callers comparing possible readings. */
export function extractAllDatesFromText(
  text: string, order: 'DMY' | 'MDY' | StatementDateOrderEvidence = 'DMY',
): Date[] {
  if (!text) return [];
  const results: Date[] = [];
  for (const token of scanDateTokens(text)) {
    if (typeof order !== 'string' && ambiguousDayMonth(token.text, order)) continue;
    const support = typeof order === 'string' ? undefined : evidenceForDate(token.text, order);
    const date = parseDate(token.text, typeof order === 'string' ? order : support?.kind === 'determined' ? support.order : 'DMY');
    if (date) results.push(date);
  }
  return results;
}

function ambiguousDayMonth(token: string, evidence: StatementDateOrderEvidence): boolean {
  const dotted = token.match(DOTTED_NUMERIC_PATTERN);
  const numeric = dotted ?? token.match(NUMERIC_DAY_MONTH_PATTERN);
  if (!numeric || evidenceForDate(token, evidence)?.kind === 'determined') return false;
  const first = +numeric[1], second = +numeric[2];
  return first !== second && first <= 12 && second <= 12;
}

interface DateOrderExample {
  readonly source: string;
  readonly normalized: string;
}

type NumericOrder = (
  | { readonly kind: 'determined'; readonly order: 'DMY' | 'MDY'; readonly example: DateOrderExample }
  | { readonly kind: 'unknown'; readonly reason: 'no_usable_numeric_dates' | 'ambiguous_numeric_dates' }
  | { readonly kind: 'conflicting'; readonly dmyExample: DateOrderExample; readonly mdyExample: DateOrderExample }
);

// Dotted dates have independent evidence. A slash-separated issue date cannot
// establish the order of a dotted transaction column, or vice versa.
export type StatementDateOrderEvidence = NumericOrder & { readonly dotted?: NumericOrder };

function evidenceForDate(token: string, evidence: StatementDateOrderEvidence) {
  return DOTTED_NUMERIC_PATTERN.test(token) ? evidence.dotted : evidence;
}

/** Optional extraction metadata; never substitute the interpreted date for missing source text. */
export function readSourceDateText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() && value.length <= 160 ? value.trim() : undefined;
}

/** This assesses interpretation only, not whether the model copied the correct source cell. */
export function isDateInterpretationUncertain(raw: unknown, evidence: StatementDateOrderEvidence): boolean {
  const source = readSourceDateText(raw);
  if (!source) return true;
  // The copied cell can contain text around the date. Keep the raw evidence,
  // but assess one complete date token. Multiple tokens leave the date's role unclear.
  const [candidate, other] = scanDateTokens(source);
  if (!candidate || other) return true;
  const token = candidate.text;
  const parsed = parseDate(token);
  if (!parsed) return true;
  // Year-first numeric source may still have two viable month/day positions.
  const yearFirst = token.match(YEAR_FIRST_NUMERIC_PATTERN) ?? token.match(COMPACT_YEAR_FIRST_PATTERN);
  if (yearFirst) {
    const reversed = calendarDate({ year: +yearFirst[1], month: +yearFirst[3] - 1, day: +yearFirst[2] });
    return reversed !== null && calendarDateKey(reversed) !== calendarDateKey(parsed);
  }
  return ambiguousDayMonth(token, evidence);
}

/** Compare only a single copied numeric date with two calendar-valid readings.
 * This cannot prove that the model copied the right cell. */
export function contradictsBothDateReadings(raw: unknown, date: Date): boolean {
  const text = readSourceDateText(raw);
  if (!text) return false;
  const [token, other] = scanDateTokens(text);
  if (!token || other || !(DOTTED_NUMERIC_PATTERN.test(token.text) || NUMERIC_DAY_MONTH_PATTERN.test(token.text))) return false;
  const dmy = parseDate(token.text, 'DMY');
  const mdy = parseDate(token.text, 'MDY');
  if (!dmy || !mdy || dmy.getTime() === mdy.getTime()) return false;
  const actual = calendarDateKey(date);
  return actual !== calendarDateKey(dmy) && actual !== calendarDateKey(mdy);
}

interface Examples {
  dmy?: DateOrderExample;
  mdy?: DateOrderExample;
  ambiguous?: boolean;
}

function conclude({ dmy, mdy, ambiguous }: Examples): NumericOrder {
  if (dmy && mdy) return { kind: 'conflicting', dmyExample: dmy, mdyExample: mdy };
  if (dmy) return { kind: 'determined', order: 'DMY', example: dmy };
  if (mdy) return { kind: 'determined', order: 'MDY', example: mdy };
  return { kind: 'unknown', reason: ambiguous ? 'ambiguous_numeric_dates' : 'no_usable_numeric_dates' };
}

/** Infer order without voting. For tabular data, use only complete, valid date
 * cells from the selected column. Never join adjacent cells into a date. */
export function identifyStatementDateOrder(source: string | Iterable<string>): StatementDateOrderEvidence {
  const regular: Examples = {};
  const dotted: Examples = {};
  const fields = typeof source === 'string' ? [source] : source;
  for (const field of fields) {
    if (typeof source !== 'string' && !parseDate(field)) continue;
    for (const { text } of scanDateTokens(field)) {
      const dot = text.match(DOTTED_NUMERIC_PATTERN);
      const match = dot ?? text.match(NUMERIC_DAY_MONTH_PATTERN);
      if (!match) continue;
      const date = parseDate(text);
      if (!date) continue;
      const group = dot ? dotted : regular;
      const example = () => ({ source: text.replace(/[ \t]+/g, ' '), normalized: calendarDateKey(date) });
      if (+match[1] > 12) group.dmy ??= example();
      else if (+match[2] > 12) group.mdy ??= example();
      else group.ambiguous = true;
    }
  }
  const order = conclude(regular);
  return dotted.dmy || dotted.mdy || dotted.ambiguous ? { ...order, dotted: conclude(dotted) } : order;
}

/** Choose a convention only within the date cell's own separator family. */
export function parseStatementDate(raw: string, evidence: StatementDateOrderEvidence) {
  const [token] = scanDateTokens(raw);
  const support = token && evidenceForDate(token.text, evidence);
  const date = parseDate(raw, support?.kind === 'determined' ? support.order : 'DMY');
  const conflict = support?.kind === 'conflicting' && date !== null &&
    parseDate(raw, 'MDY')?.getTime() !== date.getTime();
  return { date, conflict };
}

/**
 * Decode Excel's numeric calendar dates using the workbook's date system.
 * Fractional time is omitted, as for printed non-ISO dates with a clock suffix.
 */
export function excelSerialToDate(serial: number, date1904 = false): Date | null {
  if (!Number.isFinite(serial) || serial < 1 || serial > 100000) return null;
  // Modern 1900-system serials include Excel's fictitious 29 February 1900.
  // The 1904-system offset is 1,462 days; dates before 1990 remain unsupported.
  const days = Math.floor(serial) + (date1904 ? 1462 : 0);
  // Decode without a local historical offset, then reuse calendar validation.
  // Adding elapsed milliseconds to a local 1899 epoch can shift the printed day
  // when the current offset differs (DST or an international-date-line change).
  const decoded = new Date(Date.UTC(1899, 11, 30 + days));
  return calendarDate({ year: decoded.getUTCFullYear(), month: decoded.getUTCMonth(), day: decoded.getUTCDate() });
}

// PDF statements may print a day and month without a year. Dotted pairs
// are indistinguishable from amounts, so require a year for dotted numbers.
export const DATE_MONTH_SEP = new RegExp('\\b\\d{1,2}[-/ .\\t](?:' + monthNames + ')\\b', 'i');

const yearlessNamedDate = new RegExp('^' + DATE_MONTH_SEP.source + '$', 'i');

export function isDateLike(text: string): boolean {
  if (extractDateFromText(text)) return true;
  const partial = text.trim();
  if (!/^\d{1,2}[-/]\d{1,2}$/.test(partial) &&
      !yearlessNamedDate.test(partial)) return false;
  // A leap year allows 29 February without assuming the transaction's year.
  return parseDate(partial + '/2000') !== null;
}

/**
 * Parse a form <input type="date"> value ("yyyy-MM-dd") to LOCAL midnight.
 * Date-only strings parse as UTC midnight by default, which is inconsistent with the rest of
 * the dialog (local-midnight bounds, date-fns in local time). Append T00:00:00 so the value
 * parses as local midnight — the calendar date the user typed, in their own timezone.
 */
export function parseFormDate(value: string): Date | null {
  if (!value) return null;
  const parsed = new Date(`${value}T00:00:00`);
  return isNaN(parsed.getTime()) ? null : parsed;
}

