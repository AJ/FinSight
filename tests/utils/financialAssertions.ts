/** Independent assertions for recorded test data, not a replacement import validator. */
export interface StorageReadOptions {
  readonly allowMissing?: boolean;
}

export interface ReviewSession {
  transactions: Record<string, unknown>[];
  verificationReport?: Record<string, unknown>;
  currency?: Record<string, unknown>;
  statementSummary?: Record<string, unknown> | null;
  statementType?: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function readStoredJSON(raw: string | null, label: string, options: StorageReadOptions = {}): unknown {
  if (raw === null) {
    if (options.allowMissing) return null;
    throw new Error(`Expected ${label} to exist in test storage.`);
  }
  try {
    const value: unknown = JSON.parse(raw);
    return value;
  } catch {
    throw new Error(`Expected valid JSON in test storage: ${label}.`);
  }
}

function records(value: unknown, label: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error(`Expected ${label} to be an array.`);
  return value.map((row: unknown, index) => {
    if (!isRecord(row)) throw new Error(`Expected ${label}[${index}] to be an object.`);
    return row;
  });
}

export function readStoredRecords(
  raw: string | null, label: string, path: readonly string[], options: StorageReadOptions = {},
): Record<string, unknown>[] {
  const parsed = readStoredJSON(raw, label, options);
  if (raw === null && options.allowMissing) return [];
  let value = parsed;
  for (const key of path) {
    if (!isRecord(value) || !Object.hasOwn(value, key)) {
      throw new Error(`Expected ${label}.${path.join('.')} in test storage.`);
    }
    value = value[key];
  }
  return records(value, `${label}.${path.join('.')}`);
}

export function readStoredReview(
  raw: string | null, options: StorageReadOptions = {},
): ReviewSession | null {
  const parsed = readStoredJSON(raw, 'review-session-v1', options);
  if (raw === null && options.allowMissing) return null;
  if (!isRecord(parsed)) throw new Error('Expected review-session-v1 to be an object.');
  const result: ReviewSession = { transactions: records(parsed.transactions, 'review-session-v1.transactions') };
  for (const key of ['currency', 'verificationReport'] as const) {
    const value = parsed[key];
    if (value !== undefined) {
      if (!isRecord(value)) throw new Error(`Expected review-session-v1.${key} to be an object.`);
      result[key] = value;
    }
  }
  if (parsed.statementSummary !== undefined) {
    if (parsed.statementSummary !== null && !isRecord(parsed.statementSummary)) {
      throw new Error('Expected review-session-v1.statementSummary to be an object or null.');
    }
    result.statementSummary = parsed.statementSummary;
  }
  if (parsed.statementType !== undefined) {
    if (parsed.statementType !== null && typeof parsed.statementType !== 'string') {
      throw new Error('Expected review-session-v1.statementType to be a string or null.');
    }
    result.statementType = parsed.statementType;
  }
  return { ...parsed, ...result };
}

/** Validate stored ISO/calendar dates independently; do not silently normalize Feb 30 or 24:00. */
function isRecordedDate(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.exec(value);
  if (!match) return false;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match;
  const year = Number(yearText), month = Number(monthText), day = Number(dayText);
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  return calendar.getUTCFullYear() === year && calendar.getUTCMonth() === month - 1 &&
    calendar.getUTCDate() === day && (hourText === undefined ||
      (Number(hourText) < 24 && Number(minuteText) < 60 && Number(secondText) < 60)) &&
    Number.isFinite(Date.parse(value));
}

export function validateTransactionShape(tx: unknown, index: number): string[] {
  const prefix = `Tx ${index}`;
  if (!isRecord(tx)) return [`${prefix}: row is not an object`];
  const errors: string[] = [];
  if (!hasText(tx.id)) errors.push(`${prefix}: invalid or missing id`);
  if (!isRecordedDate(tx.date)) errors.push(`${prefix}: invalid or missing recorded date`);
  if (!hasText(tx.description)) errors.push(`${prefix}: invalid or missing description`);
  // An unclassified row still has its recorded placeholder category (normally other).
  if (!hasText(tx.category)) errors.push(`${prefix}: invalid or missing category`);
  // Review permits a finite zero; extraction's strictly-positive policy is tested at its own boundary.
  if (typeof tx.amount !== 'number' || !Number.isFinite(tx.amount) || tx.amount < 0) {
    errors.push(`${prefix}: amount must be a finite non-negative number`);
  }
  if (tx.type !== 'credit' && tx.type !== 'debit') errors.push(`${prefix}: invalid direction`);
  if (tx.sourceType !== 'bank' && tx.sourceType !== 'credit_card') errors.push(`${prefix}: invalid sourceType`);
  const currency = tx.localCurrency;
  if (!isRecord(currency) || typeof currency.code !== 'string' || !/^[A-Z]{3}$/.test(currency.code) ||
      !hasText(currency.symbol) || !hasText(currency.name)) {
    errors.push(`${prefix}: invalid or missing localCurrency`);
  }
  return errors;
}
