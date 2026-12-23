import type { ColumnMapping } from './columnDetection';
import { parseMonetaryCell } from './monetaryCell';

export type AmountFields = { debit: number | null; credit: number | null; amount: number | null; balance: number | null };
type AmountField = keyof AmountFields;

/** Validate participating cells before direction selection can discard an invalid value. */
export function parseTabularAmounts(row: Record<string, unknown>, mapping: ColumnMapping):
  | { ok: true; values: AmountFields }
  | { ok: false; errorMessage: string } {
  const values: AmountFields = { debit: null, credit: null, amount: null, balance: null };
  const columns: [AmountField, string | null][] = mapping.debitCol || mapping.creditCol
    ? [['debit', mapping.debitCol], ['credit', mapping.creditCol]]
    : [['amount', mapping.amountCol]];
  columns.push(['balance', mapping.balanceCol]);
  for (const [field, column] of columns) {
    if (!column) continue;
    const parsed = parseMonetaryCell(row[column]);
    if (parsed.kind === 'invalid') {
      const raw = row[column];
      const label = typeof raw === 'string' ? JSON.stringify(raw)
        : typeof raw === 'number' ? String(raw) : `<${typeof raw}>`;
      return { ok: false, errorMessage: `The ${column} column contains an invalid value (${label}). Enter a valid monetary amount.` };
    }
    if (parsed.kind === 'value') values[field] = parsed.value;
  }
  return { ok: true, values };
}
