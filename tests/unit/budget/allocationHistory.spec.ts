import { afterEach, describe, expect, it, vi } from 'vitest';
import { allocationHistory } from '@/lib/budget/allocationHistory';
import { autoFillFromTransactions } from './planFromTransactions';
import { templateFromTransactions } from './planFromTransactions';
import { BudgetHistoryError } from '@/lib/budget/historyMoney';
import { makeCategory, makeTransaction } from '@tests/unit/factories';
import { SourceType } from '@/types';

const currency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const spend = (date: string, amount = 100, category = 'groceries') =>
  makeTransaction({ date, amount, category: makeCategory(category), transactionSubType: 'purchase' });
afterEach(() => vi.useRealTimers());

describe('allocation history follows the selected budget month', () => {
  it.each([
    ['2025-10', ['2025-07', '2025-08', '2025-09']],
    ['2025-11', ['2025-08', '2025-09', '2025-10']],
    ['2025-12', ['2025-09', '2025-10', '2025-11']],
    ['2026-01', ['2025-10', '2025-11', '2025-12']],
  ])('uses the three preceding calendar months for %s, not today', (month, expected) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2030, 0, 1));
    const transactions = ['07', '08', '09', '10', '11', '12'].map(m => spend(`2025-${m}-15`));
    expect(allocationHistory(transactions, month, currency).observedMonths).toEqual(expected);
  });

  it('includes local boundary dates and leap day but excludes the selected month and older history', () => {
    const rows = [spend('2024-01-01'), spend('2024-02-29'), spend('2024-03-31'),
      spend('2023-12-31'), spend('2024-04-01')];
    expect(allocationHistory(rows, '2024-04', currency).rowCount).toBe(3);
  });

  it('uses sparse history without inserting zero months or mixing the target month', () => {
    const transactions = [spend('2025-09-10', 100), spend('2025-10-10', 99999, 'dining')];
    const history = allocationHistory(transactions, '2025-10', currency);
    expect(history.forecasts.groceries).toBe(100);
    expect(history.forecasts.dining).toBe(0);
    expect(history.rowCount).toBe(1);
    expect(history.observedLabel).toBe('Sep 2025');
    expect(history.windowLabel).toBe('Jul 2025–Sep 2025');
    expect(autoFillFromTransactions({ month: '2025-10', localIncome: 1000, transactions, baseCurrency: currency })?.allocations)
      .toEqual({ groceries: 1000 });
  });

  it('does not use selected-month spending as a fallback; templates still use defaults', () => {
    const input = { month: '2025-10', localIncome: 1000, transactions: [spend('2025-10-10')], baseCurrency: currency };
    expect(autoFillFromTransactions(input)).toBeNull();
    expect(templateFromTransactions({ ...input, template: '50/30/20' })?.allocations)
      .toEqual(templateFromTransactions({ ...input, transactions: [], template: '50/30/20' })?.allocations);
  });

  it('keeps ordinary bills and refunds, excluding credit-card repayments and transfers', () => {
    const rows = [spend('2025-09-10', 200, 'utilities'),
      makeTransaction({ date: '2025-09-11', amount: 50, category: makeCategory('utilities'), type: 'credit', transactionSubType: 'refund' }),
      makeTransaction({ date: '2025-09-11', amount: 9000, category: makeCategory('cc_bill_payment'), type: 'credit', transactionSubType: 'debt', sourceType: SourceType.CreditCard }),
      makeTransaction({ date: '2025-09-11', amount: 9000, category: makeCategory('transfer'), transactionSubType: 'self_transfer' })];
    const history = allocationHistory(rows, '2025-10', currency);
    expect(history.rowCount).toBe(2);
    expect(history.forecasts.utilities).toBe(150);
  });

  it('checks billed currencies only within the same eligible history window', () => {
    const foreign = makeTransaction({ date: '2026-09-15', localCurrency: 'USD' });
    expect(allocationHistory([spend('2025-09-15'), foreign], '2025-10', currency).rowCount).toBe(1);
    expect(allocationHistory([foreign], '2026-10', currency)).toMatchObject({ rowCount: 0, observedMonths: [], exclusionNotice: expect.stringContaining('USD') });
  });

  it('uses the median of observed months; missing months are not zero', () => {
    expect(allocationHistory([spend('2025-07-10', 100), spend('2025-09-10', 300)], '2025-10', currency)
      .forecasts.groceries).toBe(200);
  });

  it('clips the window at the earliest supported month', () => {
    expect(allocationHistory([], '0001-01', currency).observedMonths).toEqual([]);
    expect(allocationHistory([], '0001-02', currency).windowLabel).toBe('Jan 0001');
    expect(allocationHistory([], '0001-03', currency).windowLabel).toBe('Jan 0001–Feb 0001');
  });

  it.each(['0000-01', '2025-13', '2025-00', '2025-1', 'invalid'])('rejects invalid selected month %s', month => {
    expect(() => allocationHistory([], month, currency)).toThrow(BudgetHistoryError);
  });
});
