import { describe, it, expect } from 'vitest';
import { allocationHistory } from '@/lib/budget/allocationHistory';
import { suggestMonthlyBudget } from '@/lib/budget/suggestion';
import { autoFillFromTransactions } from './planFromTransactions';
import { makeTransaction } from '@tests/unit/factories';
import { Category, SourceType } from '@/models';
import '@/lib/categorization/categories';

const currency = { code: 'INR', name: 'Indian Rupee', symbol: '₹' };
const history = (rows: ReturnType<typeof makeTransaction>[]) => allocationHistory(rows, '2026-05', currency);
const purchase = (date: string, amount: number, category = 'groceries') =>
  makeTransaction({ date, amount, category: Category.fromId(category)!, transactionSubType: 'purchase' });

describe('category forecasts used by Auto-fill', () => {
  it('retains refund-only and zero-net months in the existing median without adding empty months', () => {
    const row = (date: string, amount: number, transactionSubType = 'purchase', type: 'credit' | 'debit' = 'debit') =>
      makeTransaction({ date, amount, transactionSubType, type, category: Category.fromId('groceries')! });
    const rows = [row('2026-02-10', 100), row('2026-02-11', 40, 'refund', 'credit'),
      row('2026-03-10', 80, 'refund', 'credit'), row('2026-04-10', 20), row('2026-04-11', 20, 'refund', 'credit'),
      row('2026-05-06', 1000, 'refund', 'credit'), row('2026-01-31', 1000),
      row('2026-04-01', 500, 'rewards', 'credit'), row('2026-04-02', 900, 'self_transfer', 'credit')];
    // February 60, March -80, April 0; sorted [-80, 0, 60] gives median 0.
    expect(history(rows).forecasts.groceries).toBe(0);
    expect(history([...rows].reverse()).forecasts.groceries).toBe(0);
    expect(history([row('2026-03-10', 80, 'refund', 'credit')]).forecasts.groceries).toBe(-80);
    expect(history(rows.slice(0, 2)).forecasts.groceries).toBe(60);
  });

  it('does not allocate a budget from refunds alone', () => {
    const refund = makeTransaction({ date: '2026-03-02', amount: 40, type: 'credit',
      transactionSubType: 'refund', category: Category.fromId('groceries')! });
    expect(autoFillFromTransactions({ month: '2026-05', transactions: [refund], baseCurrency: currency, localIncome: 500 })).toBeNull();
  });

  it('returns zero for each eligible category without history', () => {
    expect(history([]).forecasts).toMatchObject({ groceries: 0, dining: 0 });
  });

  it('averages February and March when April is absent and excludes January and May', () => {
    const rows = [purchase('2026-01-31', 9000), purchase('2026-02-01', 500),
      purchase('2026-03-31', 100), purchase('2026-05-01', 8000)];
    expect(history(rows).forecasts.groceries).toBe(300);
  });

  it('sums each month before taking the median and keeps categories independent', () => {
    const rows = [purchase('2026-02-02', 100), purchase('2026-02-20', 200),
      purchase('2026-03-12', 15000), purchase('2026-04-30', 400),
      purchase('2026-03-03', 500, 'dining'), purchase('2026-04-01', 200, 'dining')];
    expect(history(rows).forecasts).toMatchObject({ groceries: 400, dining: 350, housing: 0 });
    expect(history([...rows].reverse()).forecasts).toEqual(history(rows).forecasts);
  });

  it('does not use salary, loan proceeds or other receipts to fund a spending plan', () => {
    const receipt = (date: string, amount: number, transactionSubType: string, category: string, sourceType = SourceType.Bank) =>
      makeTransaction({ date, amount, type: 'credit', transactionSubType, category: Category.fromId(category)!, sourceType });
    const rows = [
      receipt('2026-03-01', 100, 'income', 'income'), receipt('2026-03-02', 10, 'interest', 'interest'),
      receipt('2026-03-03', 20, 'investment', 'dividends'), receipt('2026-04-01', 70, 'income', 'income'),
      receipt('2026-03-04', 9000, 'debt', 'loans'), receipt('2026-03-05', 8000, 'investment', 'loans'),
      receipt('2026-03-06', 7000, 'investment', 'investment'), receipt('2026-03-07', 6000, 'refund', 'groceries'),
      receipt('2026-03-08', 5000, 'rewards', 'cashback'), receipt('2026-03-09', 4000, 'adjustment', 'adjustment'),
      receipt('2026-03-10', 3000, 'self_transfer', 'transfer'),
      receipt('2026-03-11', 2000, 'debt', 'cc_bill_payment', SourceType.CreditCard),
      receipt('2026-03-12', 1000, 'rewards', 'cashback', SourceType.CreditCard),
      receipt('2026-02-01', 500, 'debt', 'loans'), // A receipt-only month is not a month of identified earnings.
      receipt('2026-01-01', 999, 'income', 'income'), receipt('2026-05-06', 999, 'income', 'income'),
    ];
    // Only the grocery refund reduces the recorded category activity.
    const receipts = rows.filter(row => row.transactionSubType !== 'refund');
    expect(history(receipts).rowCount).toBe(0);
    expect(suggestMonthlyBudget('2026-05', {}, receipts, currency)).toBeNull();
    expect(history(rows).forecasts.groceries).toBe(-6000);
    expect(suggestMonthlyBudget('2026-05', {}, rows, currency)).toEqual({
      amount: -6000, basis: 'recorded-budget-activity', months: ['2026-03'],
    });
  });
});
