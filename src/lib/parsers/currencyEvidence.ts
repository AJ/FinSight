import { debugLog, sensitiveLoggingEnabled } from '@/lib/utils/debug';

export interface CurrencyTrace {
  runId?: string;
  attempt?: number;
  chunk?: number;
  workId?: string;
  parentWorkIds?: string[];
  cause?: string;
  sourceStartLine?: number;
  sourceEndLine?: number;
}

function field(value: unknown): string | number | boolean | null {
  if (value === undefined) return '<missing>';
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : '<non-finite>';
  return '<invalid>';
}

function code(value: unknown) {
  return field(value && typeof value === 'object' && 'code' in value ? value.code : value);
}

/** Scalar snapshots: no mutable console references, statement text, names or new storage. */
export function logCurrencyEvidence(stage: string, rows: readonly unknown[], trace: CurrencyTrace = {}): void {
  if (!sensitiveLoggingEnabled()) return;
  debugLog({ file: 'lib/parsers/currencyEvidence.ts', method: 'logCurrencyEvidence', sensitive: true }, 'currency evidence', JSON.stringify({ ...trace, stage, rows: rows.map((row, index) => {
    const t = row && typeof row === 'object' ? row : {};
    const get = (key: string): unknown => key in t ? Reflect.get(t, key) : undefined;
    return { rowIndex: index, id: field(get('id')), sourceLine: field(get('sourceLine')),
      amount: field(get('amount')), billedCurrency: code(get('localCurrency')),
      originalCurrency: code(get('originalCurrency')), originalAmount: field(get('originalAmount')),
      isInternational: field(get('isInternational') ?? get('isInternationalTransaction')) };
  }) }));
}
