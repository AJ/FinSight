import { describe, it, expect } from 'vitest';
import { makeTransaction, makeCategory } from '@tests/unit/factories';
import { SourceType } from '@/types';
import { aggregateByCard,
  computeMonthlyTrend, prepareCardSpend, filterCCSpendTransactions,
} from '@/components/creditCard/spendingAggregation';

import { prepareSpendingGroups } from '@/components/creditCard/spendingMoney';
const base = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const categoriesOf = (rows: ReturnType<typeof row>[]) => prepareSpendingGroups(rows, 'category', base).groups;
const merchantsOf = (rows: ReturnType<typeof row>[]) => prepareSpendingGroups(rows, 'merchant', base).groups;
function row(amount: number, subtype = 'purchase', category = 'shopping', description = 'Merchant') {
  return makeTransaction({ amount, transactionSubType: subtype, category: makeCategory(category),
    type: ['refund', 'rewards', 'debt'].includes(subtype) ? 'credit' : 'debit',
    sourceType: SourceType.CreditCard, description, date: new Date(2025, 4, 10) });
}
function card(transaction: ReturnType<typeof row>, issuer: string, lastFour: string) {
  Object.defineProperties(transaction, { cardIssuer: { value: issuer }, cardLastFour: { value: lastFour } });
  return transaction;
}

describe('credit-card spending through real transaction routing', () => {
  it('reconciles purchases, refunds and cashback without counting payment, bank, transfer or adjustment', () => {
    const transactions = [row(1000), row(200, 'refund'), row(500, 'purchase', 'dining'),
      row(50, 'rewards', 'cashback'), row(900, 'debt', 'cc_bill_payment'),
      row(80, 'self_transfer'), row(30, 'adjustment'),
      makeTransaction({ amount: 777, transactionSubType: 'purchase', sourceType: SourceType.Bank })];
    const before = transactions.map(t => t.toJSON());
    expect(filterCCSpendTransactions(transactions)).toHaveLength(4);
    expect(prepareCardSpend(transactions).total).toBe(1250);
    const categories = categoriesOf(transactions);
    expect(categories.map(c => [c.key, c.amount])).toEqual([['shopping', 800], ['dining', 500]]);
    expect(categories.reduce((sum, c) => sum + c.amount, 0) - 50).toBe(1250);
    expect(merchantsOf(transactions).reduce((sum, c) => sum + c.amount, 0) - 50).toBe(1250);
    expect(aggregateByCard(transactions)).toMatchObject([{ label: 'Unknown card', amount: 1250 }]);
    expect(aggregateByCard(transactions)[0]).toMatchObject({ transactionCount: 4, cashback: 50,
      categoryBreakdown: { shopping: 800, dining: 500 } });
    expect(computeMonthlyTrend(transactions, 6, new Date(2025, 5, 15))[4].amount).toBe(1250);
    expect(transactions.map(t => t.toJSON())).toEqual(before);
  });

  it('retains refund-only and zero groups, with no fabricated percentage or lost remainder', () => {
    const transactions = [row(100), row(50, 'purchase', 'dining'),
      row(70, 'refund', 'travel', 'Refund merchant'), row(0, 'purchase', 'other', 'Zero merchant')];
    const categories = categoriesOf(transactions);
    expect(categories.map(c => [c.key, c.amount])).toEqual([
      ['shopping', 100], ['dining', 50], ['other', 0], ['travel', -70],
    ]);
    expect(categories.find(c => c.key === 'travel')?.percentage).toBeNull();
    expect(categories.reduce((sum, c) => sum + c.amount, 0)).toBe(80);
    const merchants = merchantsOf(transactions);
    expect(merchants.reduce((sum, c) => sum + c.amount, 0)).toBe(80);
    expect(merchants.reduce((sum, c) => sum + c.transactionCount, 0)).toBe(4);
    expect(merchants).toContainEqual(expect.objectContaining({ label: 'Refund merchant', amount: -70, transactionCount: 1 }));
  });

  it('keeps every positive category and merchant amount and count', () => {
    const transactions = Array.from({ length: 9 }, (_, i) => row(i + 1, 'purchase', 'shopping', 'Merchant ' + i));
    const merchants = merchantsOf(transactions);
    expect(merchants).toHaveLength(9);
    expect(merchants.reduce((sum, m) => sum + m.amount, 0)).toBe(45);
    expect(merchants.reduce((sum, m) => sum + m.transactionCount, 0)).toBe(9);
    const categories = categoriesOf([row(8), row(7, 'purchase', 'dining'), row(6, 'purchase', 'travel')]);
    expect(categories.reduce((sum, c) => sum + c.amount, 0)).toBe(21);
  });

  it('keeps the card, merchant, category and monthly totals equal after fractional refunds and cashback', () => {
    const rows = [row(0.1), row(0.2), row(0.29, 'refund'), row(0.01, 'rewards', 'cashback')];
    for (const order of [rows, [...rows].reverse()]) {
      expect(aggregateByCard(order)).toMatchObject([{ amount: 0, percentage: null, categoryBreakdown: { shopping: 0.01 } }]);
      expect(computeMonthlyTrend(order, 1, new Date(2025, 4, 31))[0].amount).toBe(0);
      for (const dimension of ['merchant', 'category', 'country'] as const) {
        expect(prepareSpendingGroups(order, dimension, base)).toMatchObject({
          groupedTotal: 0.01, cashback: 0.01, total: 0, groups: [{ amount: 0.01, transactionCount: 3 }],
        });
      }
    }
  });

  it('includes cashback by card while preserving unknown cards and negative totals', () => {
    const transactions = [card(row(100), 'Issuer One', '1234'),
      card(row(150, 'refund'), 'Issuer One', '1234'),
      card(row(200), 'Issuer Two', '1234'), card(row(20, 'rewards', 'cashback'), 'Issuer Two', '1234'), row(30)];
    const cards = aggregateByCard(transactions);
    expect(cards.map(c => [c.label, c.amount])).toEqual([
      ['Issuer Two ****1234', 180], ['Unknown card', 30], ['Issuer One ****1234', -50],
    ]);
    expect(cards.every(c => c.percentage === null)).toBe(true);
    expect(cards.reduce((sum, c) => sum + c.amount, 0)).toBe(prepareCardSpend(transactions).total);
    expect(aggregateByCard([...transactions].reverse())).toEqual(cards);
  });

  it('does not confuse negative stored amount with transaction direction or infer from description', () => {
    expect(prepareCardSpend([row(-200, 'purchase', 'shopping', 'REFUND'),
      row(-50, 'refund', 'shopping', 'PURCHASE')]).total).toBe(150);
    const unclassified = row(123);
    Object.defineProperty(unclassified, 'transactionSubType', { value: undefined });
    expect(filterCCSpendTransactions([unclassified])).toEqual([]);
    expect(prepareCardSpend([unclassified]).total).toBe(0);
  });

  it('keeps refunds and cashback in their transaction month, excluding outside and invalid dates', () => {
    const transactions = [row(100), row(150, 'refund'), row(10, 'rewards', 'cashback')];
    const outside = row(999);
    Object.defineProperty(outside, 'date', { value: new Date(2024, 0, 1) });
    const invalid = row(888);
    Object.defineProperty(invalid, 'date', { value: new Date(NaN) });
    const months = computeMonthlyTrend([...transactions, outside, invalid], 6, new Date(2025, 5, 15));
    expect(months).toHaveLength(6);
    expect(months[4].amount).toBe(-60);
    expect(months.filter((_, i) => i !== 4).every(m => m.amount === null)).toBe(true);
  });

  it('handles empty, zero and cashback-only data without invented category attribution', () => {
    expect(prepareCardSpend([]).total).toBe(0);
    expect(categoriesOf([])).toEqual([]);
    expect(merchantsOf([])).toEqual([]);
    expect(aggregateByCard([row(0)])[0].percentage).toBeNull();
    expect(prepareCardSpend([row(20, 'rewards', 'cashback')]).total).toBe(-20);
    expect(categoriesOf([row(20, 'rewards', 'cashback')])).toEqual([]);
    expect(merchantsOf([row(20, 'rewards', 'cashback')])).toEqual([]);
  });

  it('uses full merchant or description without shortening the grouping identity', () => {
    expect(merchantsOf([row(10, 'purchase', 'shopping', 'AMAZON RETAIL PVT LTD')])[0].label).toBe('AMAZON RETAIL PVT LTD');
    expect(merchantsOf([makeTransaction({ description: 'APPLETON HOTEL REF:123456', merchant: 'APPLETON HOTEL',
      amount: 10, transactionSubType: 'purchase', sourceType: SourceType.CreditCard })])[0].label).toBe('APPLETON HOTEL');
    // Defensive legacy-state case; normal extraction forbids blank descriptions.
    expect(merchantsOf([row(10, 'purchase', 'shopping').cloneWith({ description: '' })])).toEqual([
      expect.objectContaining({ label: 'Unknown', transactionCount: 1, amount: 10 }),
    ]);
  });

  it('groups supplied merchants across references while retaining distinct full names and meaningful numbers', () => {
    const transactions = [
      makeTransaction({ description: 'Cafe Example REF:123456', merchant: 'Cafe Example', amount: 100, sourceType: SourceType.CreditCard, transactionSubType: 'purchase' }),
      makeTransaction({ description: 'Cafe Example REF:654321', merchant: 'cafe   example', amount: 20, type: 'credit', sourceType: SourceType.CreditCard, transactionSubType: 'refund' }),
      makeTransaction({ description: 'Cafe Example Other Business', merchant: 'Cafe Example Other Business', amount: 50, sourceType: SourceType.CreditCard, transactionSubType: 'purchase' }),
      row(30, 'purchase', 'shopping', 'Cafe Example 123456'),
      row(40, 'purchase', 'shopping', 'Cafe Example 654321'),
    ];
    const merchants = merchantsOf(transactions);
    expect(merchants).toHaveLength(4);
    expect(merchants.find(m => m.key === JSON.stringify(['merchant', 'CAFE EXAMPLE']))).toMatchObject({ amount: 80, transactionCount: 2 });
    expect(merchants.reduce((sum, m) => sum + m.amount, 0)).toBe(prepareCardSpend(transactions).total);
    expect(merchantsOf([...transactions].reverse())).toEqual(merchants);
  });
});
