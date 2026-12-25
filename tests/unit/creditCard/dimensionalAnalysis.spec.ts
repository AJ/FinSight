import { describe, it, expect } from 'vitest';
import { SourceType, TransactionType } from '@/types';
import { makeTransaction, makeCategory } from '@tests/unit/factories';
import { prepareSpendingGroups } from '@/components/creditCard/spendingMoney';
import { aggregateByCard, computeMonthlyTrend } from '@/components/creditCard/spendingAggregation';

const base = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const purchase = (amount: number, date = new Date(2025, 0, 1)) =>
  makeTransaction({ amount, date, sourceType: SourceType.CreditCard, transactionSubType: 'purchase' });

describe('card spending breakdowns', () => {
  it('combines equivalent accents without merging a distinct unaccented merchant', () => {
    const rows = ['Cafe\u0301', 'Café', 'Cafe'].map((merchant, index) =>
      makeTransaction({ merchant, id: String(index), amount: [100, 200, 400][index],
        sourceType: SourceType.CreditCard, transactionSubType: 'purchase' }));
    const result = prepareSpendingGroups(rows, 'merchant', base);
    expect(result.groups).toHaveLength(2);
    expect(result.groups.find(group => group.label === 'Cafe')).toMatchObject({ amount: 400, transactionCount: 1 });
    expect(result.groups.find(group => group.label.normalize('NFC') === 'Café')).toMatchObject({ amount: 300, transactionCount: 2 });
    expect(result.total).toBe(700);
  });

  it('keeps cards distinct and uses billed amounts rather than foreign amounts', () => {
    const rows = ['1234', '5678', undefined].map((suffix, index) => {
      const txn = makeTransaction({ id: String(index), amount: 1500, sourceType: SourceType.CreditCard,
        transactionSubType: 'purchase', isInternationalTransaction: true, originalCurrency: 'USD', originalAmount: 20 });
      Object.defineProperties(txn, { cardIssuer: { value: 'Issuer' }, cardLastFour: { value: suffix } });
      return txn;
    });
    expect(aggregateByCard(rows).map(row => row.label).sort()).toEqual(['Issuer ****1234', 'Issuer ****5678', 'Unknown card']);

    expect(prepareSpendingGroups(rows, 'country', base).groups).toMatchObject([
      { label: 'International', amount: 4500, transactionCount: 3, percentage: 100 },
    ]);
  });
  it('reconciles purchases, charges, refunds and separate cashback without counting payments', () => {
    const txns = [
      makeTransaction({ id: 'purchase', amount: 1000, sourceType: SourceType.CreditCard, transactionSubType: 'purchase' }),
      makeTransaction({ id: 'tax', amount: 30, sourceType: SourceType.CreditCard, transactionSubType: 'charge', category: makeCategory('taxes') }),
      makeTransaction({ id: 'refund', amount: 200, type: 'credit', sourceType: SourceType.CreditCard, transactionSubType: 'refund' }),
      makeTransaction({ id: 'cashback', amount: 50, type: 'credit', sourceType: SourceType.CreditCard, transactionSubType: 'rewards', category: makeCategory('cashback') }),
      makeTransaction({ id: 'payment', amount: 900, type: 'credit', sourceType: SourceType.CreditCard, transactionSubType: 'debt', category: makeCategory('cc_bill_payment') }),
      makeTransaction({ id: 'adjustment', amount: 400, sourceType: SourceType.CreditCard, transactionSubType: 'adjustment' }),
    ];
    const original = JSON.stringify(txns);

    for (const dimension of ['category', 'merchant', 'country'] as const) {
      const result = prepareSpendingGroups(txns, dimension, base);
      expect(result).toMatchObject({ groupedTotal: 830, groupedCount: 3, cashback: 50, cashbackCount: 1, total: 780 });
      expect(prepareSpendingGroups([...txns].reverse(), dimension, base).groups).toEqual(result.groups);
    }
    expect(prepareSpendingGroups(txns, 'category', base).groups.find(g => g.key === 'shopping')?.amount).toBe(800);
    expect(JSON.stringify(txns)).toBe(original);
  });

  it('retains exact cancellations alongside negative and zero groups without shares', () => {
    const result = prepareSpendingGroups([purchase(0.1), purchase(0.2),
      purchase(0.3).cloneWith({ type: TransactionType.Credit, transactionSubType: 'refund' }),
      purchase(70).cloneWith({ type: TransactionType.Credit, transactionSubType: 'refund', category: 'dining' }),
      purchase(0).cloneWith({ category: 'travel' })], 'category', base);
    expect(result.groups.map(g => [g.key, g.amount, g.transactionCount, g.percentage])).toEqual([
      ['shopping', 0, 3, null], ['travel', 0, 1, null], ['dining', -70, 1, null],
    ]);
  });

  it('does not hide a missing category or assign its amount to another category', () => {
    const unknown = purchase(25);
    Object.defineProperty(unknown, 'category', { value: null });
    expect(prepareSpendingGroups([purchase(75), unknown], 'category', base).groups).toMatchObject([
      { key: 'shopping', amount: 75, percentage: 75 }, { label: 'Uncategorized', amount: 25, percentage: 25 },
    ]);
  });

  it('excludes bank receipts and incompatible card credits', () => {
    expect(prepareSpendingGroups([
      makeTransaction({ type: 'credit', transactionSubType: 'rewards' }),
      makeTransaction({ type: 'credit', transactionSubType: 'investment' }),
      makeTransaction({ type: 'credit', transactionSubType: 'purchase', sourceType: SourceType.CreditCard }),
    ], 'category', base).groups).toEqual([]);
  });

  it('includes both calendar boundaries across the year and distinguishes missing months from zero', () => {
    const start = new Date(2024, 11, 1);
    const end = new Date(2025, 1, 28, 23, 59, 59, 999);
    const rows = [purchase(1, new Date(+start - 1)), purchase(2, start), purchase(3, end),
      purchase(3, end).cloneWith({ type: TransactionType.Credit, transactionSubType: 'refund' }), purchase(4, new Date(+end + 1))];
    expect(computeMonthlyTrend(rows, 3, end)).toEqual([
      { month: 'Dec 2024', amount: 2 }, { month: 'Jan 2025', amount: null }, { month: 'Feb 2025', amount: 0 },
    ]);
    for (const count of [0, -1, 1.5]) expect(() => computeMonthlyTrend(rows, count, end)).toThrow();
    expect(() => computeMonthlyTrend(rows, 1, new Date(NaN))).toThrow();
  });
});
