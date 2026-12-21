import { describe, expect, it } from 'vitest';
import { suggestMonthlyBudget } from '@/lib/budget/suggestion';
import { autoFillFromTransactions } from './planFromTransactions';
import { templateFromTransactions } from './planFromTransactions';
import { allocationHistory } from '@/lib/budget/allocationHistory';
import { BudgetHistoryError } from '@/lib/budget/historyMoney';
import { makeBudgetPeriod, makeCategory, makeTransaction } from '@tests/unit/factories';
import { getCurrencyByCode } from '@/lib/parsers/currencyDetector';

const base = getCurrencyByCode('INR')!;
const row = (currency: string, category = 'groceries', date = '2026-03-15') => makeTransaction({
  date, localCurrency: currency, category: makeCategory(category), transactionSubType: 'purchase' });

describe('budget history units', () => {
  it('uses saved budgets independently of incompatible transaction history', () => {
    expect(suggestMonthlyBudget('2026-04', { '2026-03': makeBudgetPeriod({ month: '2026-03', income: 700 }) },
      [row('USD')], base)?.amount).toBe(700);
  });
  it('excludes foreign-only months from averages and never proposes a zero for missing INR history', () => {
    expect(suggestMonthlyBudget('2026-04', {}, [row('INR'), row('USD', 'dining', '2026-02-15')], base))
      .toMatchObject({ amount: 100, months: ['2026-03'] });
    expect(suggestMonthlyBudget('2026-04', {}, [row('USD')], base)).toBeNull();
  });
  it('uses only INR purchases for Auto-fill and template category choices', () => {
    const transactions = [row('INR'), row('USD', 'dining')];
    const input = { month: '2026-04', localIncome: 1000, transactions, baseCurrency: base };
    expect(allocationHistory(transactions, input.month, base).rowCount).toBe(1);
    expect(autoFillFromTransactions(input)?.allocations).toEqual({ groceries: 1000 });
    expect(templateFromTransactions({ ...input, template: '50/30/20' })?.allocations).toEqual({ groceries: 500 });
    expect(autoFillFromTransactions({ ...input, transactions: [transactions[1]] })).toBeNull();
  });
  it('keeps base-only templates usable with an explicit default-category notice', () => {
    const input = { month: '2026-04', template: '50/30/20' as const, localIncome: 1000, baseCurrency: base };
    const fallback = templateFromTransactions({ ...input, transactions: [row('USD')] })!;
    const defaults = templateFromTransactions({ ...input, transactions: [] })!;
    expect(fallback.allocations).toEqual(defaults.allocations);
    expect(fallback.historyIssue).toMatch(/default categories/);
  });
  it('keeps no history, genuine zero, unrelated dates and foreign original amounts distinct', () => {
    expect(suggestMonthlyBudget('2026-04', {}, [], base)).toBeNull();
    expect(suggestMonthlyBudget('2026-04', {}, [row('INR').cloneWith({ amount: 0 })], base)?.amount).toBe(0);
    const rows = [row('INR').cloneWith({ originalCurrency: getCurrencyByCode('USD'), originalAmount: 2 }), row('USD', 'groceries', '2024-01-01')];
    const before = JSON.stringify(rows);
    expect(suggestMonthlyBudget('2026-04', {}, rows, base)?.amount).toBe(100);
    expect(JSON.stringify(rows)).toBe(before);
  });
});

describe('money in the selected budget history', () => {
  it.each([
    ['INR', 100.04, 128.05, 228.09, 0],
    ['INR', 225.01, 43.03, 217.54, 50.5],
    ['INR', 100.04, 128.05, 228.08, 0.01],
    ['JPY', 100, 128, 228, 0],
    ['KWD', 1.001, 2.002, 3.002, 0.001],
  ] as const)('keeps %s purchases %s and %s less %s independent of order', (code, a, b, credit, net) => {
    const currency = getCurrencyByCode(code)!;
    const purchase = (amount: number) => row(code).cloneWith({ amount });
    const refund = makeTransaction({ date: '2026-03-18', amount: credit, localCurrency: code,
      category: makeCategory('groceries'), type: 'credit', transactionSubType: 'refund' });
    for (const transactions of [[purchase(a), purchase(b), refund], [purchase(a), refund, purchase(b)]]) {
      expect(allocationHistory(transactions, '2026-04', currency).forecasts.groceries).toBe(net);
      expect(suggestMonthlyBudget('2026-04', {}, transactions, currency)?.amount).toBe(net);
      const result = autoFillFromTransactions({ month: '2026-04', localIncome: 3000, transactions, baseCurrency: currency });
      if (net === 0) expect(result).toBeNull();
      else expect(result?.allocations).toEqual({ groceries: 3000 });
    }
  });

  it('retains half a paisa in a two-month median and mean', () => {
    const rows = [row('INR').cloneWith({ amount: 1.01 }),
      row('INR', 'groceries', '2026-01-01').cloneWith({ amount: 1 })];
    expect(allocationHistory(rows, '2026-04', base).forecasts.groceries).toBe(1.005);
    expect(suggestMonthlyBudget('2026-04', {}, rows, base)?.amount).toBe(1.005);
  });
});

it.each([1.005, 1e20])('reports unrepresentable INR history (%s) instead of rounding it into a plan', amount => {
  const rows = [row('INR').cloneWith({ amount })];
  expect(() => allocationHistory(rows, '2026-04', base)).toThrow(BudgetHistoryError);
  expect(() => suggestMonthlyBudget('2026-04', {}, rows, base)).toThrow(BudgetHistoryError);
});
