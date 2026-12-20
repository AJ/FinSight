import { format } from 'date-fns';
import { monthKey } from '@/lib/dateFormatter';
import type { BudgetPeriod, Transaction, Currency } from '@/types';
import { historyAmount, monthlyActivity, previousBudgetMonths } from './historyMoney';
import { budgetMonthDate, parseBudgetMonth } from './budgetMonth';

export interface BudgetSuggestion {
  amount: number;
  basis: 'saved-budgets' | 'recorded-budget-activity';
  months: string[];
}

/** A planning suggestion, never a prediction of income or future receipts. */
export function suggestMonthlyBudget(
  month: string,
  periods: Record<string, BudgetPeriod>,
  transactions: Transaction[],
  baseCurrency?: Currency,
): BudgetSuggestion | null {
  const selected = parseBudgetMonth(month);
  if (periods[month] || !selected) return null;
  const previous = previousBudgetMonths(selected);
  if (!previous.length) return null;
  const budgets = previous.flatMap(date => {
    const key = monthKey(date);
    // The persisted `income` field is the user-entered total budget, not measured income.
    const amount = periods[key]?.income;
    return amount != null && Number.isFinite(amount) && amount >= 0 ? [{ key, amount }] : [];
  });
  if (budgets.length) {
    return {
      amount: budgets.reduce((sum, entry) => sum + entry.amount, 0) / budgets.length,
      basis: 'saved-budgets',
      months: budgets.map(entry => entry.key),
    };
  }
  const { totals, scale } = monthlyActivity(transactions, previous[0], selected, baseCurrency);
  if (!totals.size) return null;
  const sum = [...totals.values()].reduce((total, value) => total + value, BigInt(0));
  return {
    amount: historyAmount(sum, totals.size * scale),
    basis: 'recorded-budget-activity',
    months: [...totals.keys()].sort(),
  };
}

export function budgetSuggestionLabel(suggestion: BudgetSuggestion): string {
  const source = suggestion.basis === 'saved-budgets' ? 'saved budgets' : 'recorded budget activity';
  const months = suggestion.months.map(key => format(budgetMonthDate(key), 'MMM yyyy'));
  return `Average of ${source} in ${months.length} ${months.length === 1 ? 'month' : 'months'}: ${months.join(', ')}.`;
}
