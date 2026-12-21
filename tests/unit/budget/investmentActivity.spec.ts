import { describe, expect, it } from 'vitest';
import { SourceType } from '@/models/SourceType';
import { rolesOf } from '@/lib/analytics';
import { spendingContributionOf } from '@/lib/analytics';
import { computeBudgetProgress } from '@/lib/budget/progressCalculation';
import { computeSparklineData } from '@/lib/budget/sparklineData';
import { allocationHistory } from '@/lib/budget/allocationHistory';
import { autoFillFromTransactions } from './planFromTransactions';
import { suggestMonthlyBudget } from '@/lib/budget/suggestion';
import { buildInsightEvidence } from '@/lib/insights/evidence';
import { makeBudgetPeriod, makeCategory, makeTransaction } from '@tests/unit/factories';
import '@/lib/categorization/categories';

const currency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const investment = (date: string, amount: number, type: 'debit' | 'credit' = 'debit') =>
  makeTransaction({ date, amount, type, sourceType: SourceType.Bank,
    transactionSubType: 'investment', category: makeCategory('investment') });

describe('E-07 budget investment activity', () => {
  it('counts valid investment debits in Budget but not central Spend or redemptions', () => {
    const debit = investment('2026-04-10', 100);
    const redemption = investment('2026-04-11', 40, 'credit');
    const cardInvestment = makeTransaction({ date: '2026-04-12', amount: 70,
      sourceType: SourceType.CreditCard, transactionSubType: 'investment', category: makeCategory('investment') });
    const otherCategory = makeTransaction({ date: '2026-04-13', amount: 80,
      transactionSubType: 'investment', category: makeCategory('shopping') });
    expect(rolesOf(debit)).toEqual(['outflow', 'investment']);
    expect(spendingContributionOf(debit).grossSpend).toBe(0);
    const { progress: entries, history } = computeBudgetProgress({ allocations: [{ categoryId: 'investment', amount: 150 }] },
      [debit, redemption, cardInvestment, otherCategory], '2026-04', currency);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ categoryId: 'investment', budgeted: 150, spent: 100,
      remaining: 50, percentUsed: 66.7 });
    expect(computeSparklineData(history, 'investment', 1, new Date(2026, 3, 15)))
      .toEqual([{ month: '2026-04', amount: 100 }]);
  });

  it('uses valid investments for history, Auto-fill and first budget suggestions', () => {
    const rows = [investment('2026-01-10', 100), investment('2026-02-10', 200),
      investment('2026-03-10', 300), investment('2026-03-11', 999, 'credit')];
    const history = allocationHistory(rows, '2026-04', currency);
    expect(history.rowCount).toBe(3);
    expect(history.forecasts.investment).toBe(200);
    expect(autoFillFromTransactions({ month: '2026-04', localIncome: 500, transactions: rows,
      baseCurrency: currency })?.allocations).toEqual({ investment: 500 });
    expect(suggestMonthlyBudget('2026-04', {}, rows, currency)).toEqual({
      amount: 200, basis: 'recorded-budget-activity', months: ['2026-01', '2026-02', '2026-03'],
    });
  });

  it('keeps budget Insights aligned with Track while spending evidence stays separate', () => {
    const evidence = buildInsightEvidence({ transactions: [investment('2025-12-10', 100)],
      budgets: { '2025-12': makeBudgetPeriod({ month: '2025-12', income: 150,
        allocations: [{ categoryId: 'investment', amount: 150 }] }) },
      scope: 'all', currencyCode: 'INR', today: new Date(2025, 11, 20) });
    expect(evidence?.findings.find(f => f.id === 'budget-overall')?.facts)
      .toContain('Budget activity in matching dates: 100.00');
    expect(evidence?.findings.find(f => f.id === 'budget-category-investment')?.facts)
      .toContain('Category budget activity in exactly those dates: 100.00');
  });

  it('excludes foreign investment activity from both budget totals and category allocations', () => {
    const usdInvestment = makeTransaction({ date: '2025-12-10', amount: 100,
      type: 'debit', sourceType: SourceType.Bank, transactionSubType: 'investment',
      category: makeCategory('investment'), localCurrency: 'USD' });
    const evidence = buildInsightEvidence({ transactions: [usdInvestment],
      budgets: { '2025-12': makeBudgetPeriod({ month: '2025-12', income: 150,
        allocations: [{ categoryId: 'investment', amount: 150 }] }) },
      scope: 'all', currencyCode: 'INR', today: new Date(2025, 11, 20) });
    expect(evidence?.budgetNotice).toContain('1 transaction billed in USD');
    expect(evidence?.findings.find(f => f.id === 'budget-overall')?.facts)
      .toContain('Budget activity in matching dates: 0.00');
    expect(evidence?.findings.find(f => f.id === 'budget-category-investment')?.facts)
      .toContain('Category remaining across matching months: 150.00');
  });
});
