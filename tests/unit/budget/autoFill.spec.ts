import { describe, it, expect } from 'vitest';
import { addMonths, format, subMonths } from 'date-fns';
import { autoFillFromTransactions as computeWithCurrency } from './planFromTransactions';
import { makeTransaction, makeCategory } from '@tests/unit/factories';
import { Category } from '@/models';
import '@/lib/categorization/categories';
import { TransactionType } from '@/models/TransactionType';
const computeAutoFill = (input: Omit<Parameters<typeof computeWithCurrency>[0], 'baseCurrency' | 'month'>) =>
  computeWithCurrency({ ...input, month: format(addMonths(new Date(), 1), 'yyyy-MM'), baseCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' } });

/**
 * Helper: create expense transactions spread across the last 3 months so the
 * median-monthly-forecast produces a predictable value. Dates are relative to
 * `now`; this test budgets for next month, so these are its preceding months.
 *
 * Putting the same amount in each of 3 distinct months yields a median equal to
 * that amount.
 */
function spreadAcrossMonths(
  categoryId: string,
  monthlyAmount: number,
  monthsAgo: number[] = [2, 1, 0],
): ReturnType<typeof makeTransaction>[] {
  const cat = Category.fromId(categoryId) ?? makeCategory(categoryId);
  const now = new Date();
  return monthsAgo.map((ago) =>
    makeTransaction({
      date: subMonths(now, ago),
      amount: monthlyAmount,
      category: cat,
    }),
  );
}

describe('computeAutoFill', () => {
  it('uses positive forecast totals for its 90% threshold even when another category is net negative', () => {
    const transactions = [...spreadAcrossMonths('groceries', 80), ...spreadAcrossMonths('dining', 20),
      ...spreadAcrossMonths('shopping', 80).map(t => t.cloneWith({ type: TransactionType.Credit, transactionSubType: 'refund' }))];
    const result = computeAutoFill({ localIncome: 10000, transactions });
    // Positive history totals 100: 80 alone is below the 90 threshold, so both categories participate.
    expect(result!.allocations).toEqual({ groceries: 8000, dining: 2000 });
    expect(result!.hidden).toContain('shopping');
  });

  it('does not propose a budget from entirely refunded history', () => {
    const transactions = spreadAcrossMonths('groceries', 80).map(t => t.cloneWith({ type: TransactionType.Credit, transactionSubType: 'refund' }));
    expect(computeAutoFill({ localIncome: 10000, transactions })).toBeNull();
  });
  it('returns null when all forecasts are zero (empty transactions)', () => {
    const result = computeAutoFill({
      localIncome: 50000,
      transactions: [],
    });

    expect(result).toBeNull();
  });

  it('returns null when the chosen budget is zero', () => {
    const transactions = spreadAcrossMonths('groceries', 3000);

    const result = computeAutoFill({
      localIncome: 0,
      transactions,
    });

    expect(result).toBeNull();
  });

  it('uses the chosen budget total', () => {
    const transactions = spreadAcrossMonths('groceries', 3000);

    const result = computeAutoFill({
      localIncome: 50000,
      transactions,
    });

    expect(result).not.toBeNull();
    expect(result!.income).toBe(50000);
  });

  it.each([-100, Number.NaN, Number.POSITIVE_INFINITY])('rejects an invalid chosen total: %s', localIncome => {
    const transactions = spreadAcrossMonths('groceries', 3000);

    const result = computeAutoFill({
      localIncome,
      transactions,
    });

    expect(result).toBeNull();
  });

  it('selects categories covering top 90% cumulative spend', () => {
    // Create categories with very different spend levels:
    //   groceries: 5000/month  (median of 5000, 5000, 5000)
    //   dining:    2000/month  (median of 2000, 2000, 2000)
    //   entertainment: 200/month (median of 200, 200, 200)
    // Total forecast = 7200, 90% threshold = 6480
    // Sorted: groceries(5000), dining(2000), entertainment(200)
    // Cumulative after groceries: 5000 (< 6480), include dining
    // Cumulative after dining: 7000 (>= 6480), stop
    // So selected = [groceries, dining], entertainment is hidden
    const transactions = [
      ...spreadAcrossMonths('groceries', 5000),
      ...spreadAcrossMonths('dining', 2000),
      ...spreadAcrossMonths('entertainment', 200),
    ];

    const result = computeAutoFill({
      localIncome: 15000,
      transactions,
    });

    expect(result).not.toBeNull();
    expect(result!.allocations).toHaveProperty('groceries');
    expect(result!.allocations).toHaveProperty('dining');
    expect(result!.allocations).not.toHaveProperty('entertainment');
    expect(result!.hidden).toContain('entertainment');
  });

  it('distributes budget proportionally to forecast amounts', () => {
    // groceries: 3000/month, dining: 1000/month
    // Selected total forecast = 4000
    // groceries share = 3000/4000 = 75%, dining share = 1000/4000 = 25%
    // Budget = 10000: groceries gets 7500 and dining gets 2500.
    const transactions = [
      ...spreadAcrossMonths('groceries', 3000),
      ...spreadAcrossMonths('dining', 1000),
    ];

    const result = computeAutoFill({
      localIncome: 10000,
      transactions,
    });

    expect(result).not.toBeNull();
    expect(result!.allocations['groceries']).toBe(7500);
    expect(result!.allocations['dining']).toBe(2500);
  });

  it('balances whole-unit rounding without rounding to hundreds', () => {
    // Distribute whole-unit leftovers without changing the chosen total.
    const transactions = [
      ...spreadAcrossMonths('groceries', 3100),
      ...spreadAcrossMonths('dining', 1300),
    ];

    const result = computeAutoFill({
      localIncome: 8000,
      transactions,
    });

    expect(result).not.toBeNull();
    expect(result!.allocations).toEqual({ groceries: 5636, dining: 2364 });
  });

  it('preserves the chosen total instead of rounding independently to thousands', () => {
    // groceries: 5000/month, dining: 2000/month, transportation: 1000/month
    // Total forecast = 8000, threshold = 7200
    // Sorted: groceries(5000) → cum=5000 < 7200, dining(2000) → cum=7000 < 7200,
    // transportation(1000) → cum=8000 >= 7200
    // All three selected. Selected total = 8000.
    // Independent thousand rounding previously produced 31000; exact shares total 30000.
    const transactions = [
      ...spreadAcrossMonths('groceries', 5000),
      ...spreadAcrossMonths('dining', 2000),
      ...spreadAcrossMonths('transportation', 1000),
    ];

    const result = computeAutoFill({
      localIncome: 30000,
      transactions,
    });

    expect(result).not.toBeNull();
    expect(result!.allocations).toEqual({ groceries: 18750, dining: 7500, transportation: 3750 });
  });

  it('hides unselected categories', () => {
    // Only groceries has spending. All other budgetable categories should be hidden.
    const transactions = spreadAcrossMonths('groceries', 3000);

    const result = computeAutoFill({
      localIncome: 10000,
      transactions,
    });

    expect(result).not.toBeNull();
    // groceries is the only category with forecast > 0, so only it is selected
    expect(result!.allocations).toHaveProperty('groceries');
    // Every other budgetable category should be in hidden
    expect(result!.hidden).not.toContain('groceries');
    // Spot-check a few known budgetable expense categories
    expect(result!.hidden).toContain('dining');
    expect(result!.hidden).toContain('transportation');
    expect(result!.hidden).toContain('entertainment');
  });

  it('handles single category with all spending', () => {
    // Only groceries has transactions. It covers 100% of spend, which is >= 90%.
    const transactions = spreadAcrossMonths('groceries', 4000);

    const result = computeAutoFill({
      localIncome: 10000,
      transactions,
    });

    expect(result).not.toBeNull();
    // Single category gets the entire chosen budget.
    expect(result!.allocations['groceries']).toBe(10000);
    // Only one allocation key
    expect(Object.keys(result!.allocations)).toHaveLength(1);
    // All other categories hidden
    expect(result!.hidden.length).toBeGreaterThan(0);
    expect(result!.hidden).not.toContain('groceries');
  });
});
