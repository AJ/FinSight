import type { AmountFields } from './tabularAmounts';
import type { ColumnMapping } from './columnDetection';

const isEmpty = (value: unknown): boolean => value == null || String(value).trim() === '';

/** Only an exact label with no posting evidence can be a snapshot.
 * A populated Type, extra narration or conflicting totals require review. */
export function balanceSummary(row: Record<string, unknown>, mapping: ColumnMapping, values: AmountFields): 'skip' | 'conflict' | null {
  const narration = mapping.descriptionCols.map(column => String(row[column] ?? '').trim()).filter(Boolean);
  if (narration.length !== 1) return null;
  const label = narration[0].replace(/\s+/g, ' ').replace(/[:.]$/, '').trim();
  if (!/^(?:(?:opening|closing|previous) balance|balance (?:brought forward|carried forward|b\/f|c\/f))$/i.test(label)) return null;
  const type = mapping.typeCol ? String(row[mapping.typeCol] ?? '').trim() : '';
  if (type && type !== '0') return null;
  if (values.debit || values.credit) return null;
  if (values.balance !== null) {
    return values.amount && values.amount !== values.balance ? 'conflict' : 'skip';
  }
  return values.amount !== null ? 'skip' : null;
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
