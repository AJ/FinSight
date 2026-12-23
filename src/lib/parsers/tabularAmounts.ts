import type { CurrencyMark } from './currencyDetector';
import type { ColumnMapping } from './columnDetection';
import { parseMonetaryCell } from './monetaryCell';

export type AmountFields = { debit: number | null; credit: number | null; amount: number | null; balance: number | null };
type AmountField = keyof AmountFields;

/** Validate participating cells before direction selection can discard an invalid value. */
export function parseTabularAmounts(row: Record<string, unknown>, mapping: ColumnMapping, marks: CurrencyMark[] = []):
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
    if (parsed.kind === 'value') {
      values[field] = parsed.value;
      if (parsed.currency && field !== 'balance') marks.push(parsed.currency);
    }
  }
  // Directional columns take priority, but cannot prove a row is empty
  // when a second amount on the same row records a movement.
  if (!values.debit && !values.credit) {
    for (const column of mapping.otherAmounts ?? []) {
      const other = parseMonetaryCell(row[column]);
      if (other.kind === 'invalid' || (other.kind === 'value' && other.value !== 0)) {
        return { ok: false, errorMessage: `The "${column}" value conflicts with empty or zero debit and credit amounts. Check this row.` };
      }
    }
  }
  return { ok: true, values };
}
