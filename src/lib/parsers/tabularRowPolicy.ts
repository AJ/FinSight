import type { AmountFields } from './tabularAmounts';
import type { ColumnMapping } from './columnDetection';

const isEmpty = (value: unknown): boolean => value == null || String(value).trim() === '';

/** Exact balance labels in a single Amount layout are snapshots, not movements.
 * A directional column or any additional narration prevents this exclusion. */
export function isAmountOnlyBalanceSummary(row: Record<string, unknown>, mapping: ColumnMapping): boolean {
  if (!mapping.amountCol || mapping.debitCol || mapping.creditCol || mapping.typeCol) return false;
  const narration = mapping.descriptionCols.map(column => String(row[column] ?? '').trim()).filter(Boolean);
  if (narration.length !== 1) return false;
  const label = narration[0].replace(/\s+/g, ' ').replace(/[:.]$/, '').trim();
  return /^(?:(?:opening|closing|previous) balance|balance (?:brought forward|carried forward|b\/f|c\/f))$/i.test(label);
}

/** Only source-proven non-data rows may be ignored; do not guess at footers. */
export function isBlankOrRepeatedHeader(row: Record<string, unknown>, mapping: ColumnMapping): boolean {
  const populated = Object.entries(row).filter(([, value]) => !isEmpty(value));
  if (populated.length === 0) return true;
  return !!mapping.dateCol && row[mapping.dateCol] === mapping.dateCol
    && populated.every(([header, value]) => String(value).trim() === header.trim());
}

/** Validate every supplied amount and balance first. A missing amount alone
 * cannot establish zero movement, and a balance is never a posting. */
export function isExplicitZeroMovement({ debit, credit, amount }: AmountFields): boolean {
  const values = [debit, credit, amount];
  return values.includes(0) && values.every(value => value === null || value === 0);
}
