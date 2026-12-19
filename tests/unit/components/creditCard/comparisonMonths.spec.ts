import { describe, expect, it } from 'vitest';
import { getComparisonMonths } from '@/components/creditCard/periodComparison';
import { SourceType } from '@/types';
import { makeCategory, makeTransaction } from '@tests/unit/factories';

describe('calendar comparison month options', () => {
  it('includes gaps, crosses years, excludes bank dates, and is independent of input order', () => {
    const rows = [makeTransaction({ sourceType: SourceType.CreditCard, date: new Date(2025, 0, 15) }),
      makeTransaction({ sourceType: SourceType.CreditCard, date: new Date(2024, 10, 15) }),
      makeTransaction({ sourceType: SourceType.Bank, date: new Date(2026, 0, 15) })];
    const labels = (input: typeof rows) => getComparisonMonths(input).map(date => [date.getFullYear(), date.getMonth() + 1]);
    expect(labels(rows)).toEqual([[2025, 1], [2024, 12], [2024, 11]]);
    expect(labels([...rows].reverse())).toEqual(labels(rows));
  });
  it('retains more than six months of history, including months with only excluded card payments', () => {
    const rows = [makeTransaction({ sourceType: SourceType.CreditCard, date: new Date(2023, 0, 1) }),
      makeTransaction({ sourceType: SourceType.CreditCard, date: new Date(2025, 0, 1),
        type: 'credit', transactionSubType: 'debt', category: makeCategory('cc_bill_payment') })];
    expect(getComparisonMonths(rows)).toHaveLength(25);
  });
  it('returns no choices for bank-only, empty or invalid-dated card input', () => {
    expect(getComparisonMonths([])).toEqual([]);
    expect(getComparisonMonths([makeTransaction({ sourceType: SourceType.Bank })])).toEqual([]);
    expect(getComparisonMonths([makeTransaction({ sourceType: SourceType.CreditCard }).cloneWith({ date: 'invalid' })])).toEqual([]);
  });
  it('extends the transaction range to include both earlier and later statements', () => {
    const april = makeTransaction({ sourceType: SourceType.CreditCard, date: '2025-04-14' });
    const dates = [new Date(2025, 1, 12), new Date(2025, 5, 2), new Date(NaN)];
    expect(getComparisonMonths([april], dates).map(date => date.getMonth())).toEqual([5, 4, 3, 2, 1]);
    expect(getComparisonMonths([], dates)).toHaveLength(5);
  });
});
