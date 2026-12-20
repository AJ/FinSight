import { describe, expect, it } from 'vitest';
import { budgetSuggestionLabel, suggestMonthlyBudget } from '@/lib/budget/suggestion';
import { makeBudgetPeriod, makeCategory, makeTransaction } from '@tests/unit/factories';
import { SourceType } from '@/types';

describe('monthly budget suggestion', () => {
  it('averages available saved totals in the preceding three calendar months, not allocations or older budgets', () => {
    const periods = Object.fromEntries([
      makeBudgetPeriod({ month: '2025-12', income: 999999 }),
      makeBudgetPeriod({ month: '2026-01', income: 120, allocations: [{ categoryId: 'groceries', amount: 10 }] }),
      makeBudgetPeriod({ month: '2026-03', income: 240 }),
      makeBudgetPeriod({ month: '2026-05', income: 888888 }),
    ].map(period => [period.month, period]));
    const rows = [makeTransaction({ date: '2026-02-15', amount: 5000 })];
    const before = JSON.stringify(periods);
    expect(suggestMonthlyBudget('2026-04', periods, rows)).toEqual({
      amount: 180, basis: 'saved-budgets', months: ['2026-01', '2026-03'],
    });
    expect(JSON.stringify(periods)).toBe(before);
  });

  it('never suggests overwriting the selected month, including a saved zero total', () => {
    expect(suggestMonthlyBudget('2026-04', { '2026-04': makeBudgetPeriod({ month: '2026-04', income: 0 }) }, [])).toBeNull();
  });

  it('includes an explicitly saved zero in the budget average', () => {
    const periods = {
      '2026-02': makeBudgetPeriod({ month: '2026-02', income: 0 }),
      '2026-03': makeBudgetPeriod({ month: '2026-03', income: 100 }),
    };
    expect(suggestMonthlyBudget('2026-04', periods, [])!.amount).toBe(50);
  });

  it('falls back to category budget activity, without dividing by absent months or including general cashback, receipts or payments', () => {
    const rows = [
      makeTransaction({ date: '2026-01-10', amount: 100 }),
      makeTransaction({ date: '2026-01-11', amount: 20, type: 'credit', transactionSubType: 'refund' }),
      makeTransaction({ date: '2026-03-10', amount: 50, sourceType: SourceType.CreditCard }),
      makeTransaction({ date: '2026-03-11', amount: 10, type: 'credit', transactionSubType: 'rewards', category: makeCategory('cashback'), sourceType: SourceType.CreditCard }),
      makeTransaction({ date: '2026-03-12', amount: 5000, type: 'credit', transactionSubType: 'debt', category: makeCategory('cc_bill_payment'), sourceType: SourceType.CreditCard }),
      makeTransaction({ date: '2026-03-12', amount: 9000, type: 'credit', transactionSubType: 'debt', category: makeCategory('loans') }),
      makeTransaction({ date: '2026-03-12', amount: 7000, type: 'credit', transactionSubType: 'income', category: makeCategory('income') }),
      makeTransaction({ date: '2025-12-10', amount: 9999 }),
      makeTransaction({ date: '2026-04-10', amount: 9999 }),
    ];
    const expected = { amount: 65, basis: 'recorded-budget-activity', months: ['2026-01', '2026-03'] };
    expect(suggestMonthlyBudget('2026-04', {}, rows)).toEqual(expected);
    expect(suggestMonthlyBudget('2026-04', {}, [...rows].reverse())).toEqual(expected);
  });

  it('counts a recorded zero-net month, and preserves a refund-only negative month in the average', () => {
    const rows = [
      makeTransaction({ date: '2026-02-01', amount: 100 }),
      makeTransaction({ date: '2026-02-02', amount: 100, type: 'credit', transactionSubType: 'refund' }),
      makeTransaction({ date: '2026-03-01', amount: 20, type: 'credit', transactionSubType: 'refund' }),
    ];
    expect(suggestMonthlyBudget('2026-04', {}, rows)).toEqual({
      amount: -10, basis: 'recorded-budget-activity', months: ['2026-02', '2026-03'],
    });
  });

  it('handles year boundaries and does not use saved budgets outside the three-month window', () => {
    const periods = { '2025-09': makeBudgetPeriod({ month: '2025-09', income: 50000 }) };
    const rows = [makeTransaction({ date: '2025-12-31', amount: 90 })];
    expect(suggestMonthlyBudget('2026-01', periods, rows)).toEqual({ amount: 90, basis: 'recorded-budget-activity', months: ['2025-12'] });
  });

  it('returns no suggestion without history or for an invalid selected month', () => {
    expect(suggestMonthlyBudget('2026-04', {}, [])).toBeNull();
    expect(suggestMonthlyBudget('2026-13', {}, [])).toBeNull();
  });

  it('identifies its source, actual months and available-month count', () => {
    expect(budgetSuggestionLabel({ amount: 10, basis: 'recorded-budget-activity', months: ['2025-11', '2026-01'] }))
      .toBe('Average of recorded budget activity in 2 months: Nov 2025, Jan 2026.');
  });
});

describe('calendar limits', () => {
  const periods = {
    '1901-03': makeBudgetPeriod({ month: '1901-03', income: 1901 }),
    '0001-03': makeBudgetPeriod({ month: '0001-03', income: 75 }),
  };
  it('keeps years below 100 in their own century, including the label', () => {
    const result = suggestMonthlyBudget('0001-04', periods, []);
    expect(result).toEqual({ amount: 75, months: ['0001-03'], basis: 'saved-budgets' });
    expect(budgetSuggestionLabel(result!)).toContain('Mar 0001');
  });
  it('never borrows a later month at the lower calendar limit', () => {
    expect(suggestMonthlyBudget('0001-01', periods, [])).toBeNull();
    expect(suggestMonthlyBudget('0000-04', { '1900-03': makeBudgetPeriod({ month: '1900-03' }) }, [])).toBeNull();
  });
});
