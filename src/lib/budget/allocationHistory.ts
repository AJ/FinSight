import { format } from 'date-fns';
import type { Currency, Transaction } from '@/types';
import { forecastAllBudgetCategories } from '@/lib/forecaster';
import { getBudgetableCategoryIds } from './categoryEligibility';
import { BudgetHistoryError, exclusionText, monthlyActivity, previousBudgetMonths } from './historyMoney';
import { budgetMonthDate, parseBudgetMonth } from './budgetMonth';

/** One shared basis for Auto-fill, its availability notice and template categories. */
export function allocationHistory(transactions: Transaction[], month: string, currency: Currency) {
  const target = parseBudgetMonth(month);
  if (!target) {
    throw new BudgetHistoryError('Select a valid budget month to use budget activity history.');
  }
  const previous = previousBudgetMonths(target);
  const categoryIds = getBudgetableCategoryIds();
  const history = monthlyActivity(transactions, previous[0] ?? target, target, currency, new Set(categoryIds));
  const observedMonths = [...history.totals.keys()].sort();
  return {
    exclusionNotice: exclusionText(history.excluded),
    forecasts: forecastAllBudgetCategories(categoryIds, history.categories, history.scale),
    rowCount: history.rowCount,
    observedMonths,
    windowLabel: previous.length > 1
      ? `${format(previous[0], 'MMM yyyy')}–${format(previous[previous.length - 1], 'MMM yyyy')}`
      : previous.length ? format(previous[0], 'MMM yyyy') : 'earlier months',
    observedLabel: observedMonths.map(key => format(budgetMonthDate(key), 'MMM yyyy')).join(', '),
  };
}

/** Keep failures alongside valid history so templates can still offer defaults. */
export function prepareAllocationHistory(transactions: Transaction[], month: string, currency: Currency) {
  try {
    return allocationHistory(transactions, month, currency);
  } catch (error) {
    if (!(error instanceof BudgetHistoryError)) throw error;
    return error;
  }
}

export type AllocationHistory = ReturnType<typeof prepareAllocationHistory>;
