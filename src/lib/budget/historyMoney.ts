import { subMonths } from 'date-fns';
import { currencyScale, minorUnits } from '@/lib/currencyPrecision';
import { monthKey } from '@/lib/dateFormatter';
import { budgetActivityContributionOf, isBudgetActivity } from './budgetActivity';
import { SourceType, type Currency, type Transaction } from '@/types';
import { moneyIssue } from '@/lib/analytics/monetaryPresentation';
import { checkMonetaryInputs } from '@/lib/analytics/inputs';

/** Distinguishes unusable history from a valid zero or an absent history. */
export class BudgetHistoryError extends Error {}

function historyScale(rows: Transaction[], baseCurrency?: Currency) {
  const readiness = checkMonetaryInputs(rows.map(row => ({ id: row.id,
    amount: row.amount, currency: row.localCurrency })), baseCurrency);
  const issue = moneyIssue(readiness);
  if (issue) throw new BudgetHistoryError(`Budget activity history unavailable. ${issue}`);
  return readiness.status === 'ready' ? currencyScale(readiness.currency.code) : 1;
}

export function previousBudgetMonths(target: Date) {
  return [3, 2, 1].map(offset => subMonths(target, offset)).filter(date => date.getFullYear() >= 1);
}

export type Exclusion = { month: string; categoryId: string; code: string };

export function exclusionText(rows: Exclusion[]) {
  const codes = [...new Set(rows.map(row => row.code))].sort().join(', ');
  return rows.length ? `Excludes ${rows.length} transaction${rows.length === 1 ? '' : 's'} billed in ${codes}.` : '';
}

// Only eligible billed amounts affect a budget. Original foreign charges
// already billed in the base currency are included at their billed amount.
export function monthlyActivity(
  transactions: Transaction[], start: Date, target: Date, baseCurrency?: Currency,
  eligible?: ReadonlySet<string>,
) {
  const excluded: Exclusion[] = [];
  const rows = transactions.filter(row => {
    if (!(row.date >= start && row.date < target) ||
        (eligible && !eligible.has(row.category.id)) || !isBudgetActivity(row)) return false;
    const code = row.localCurrency.code.trim().toUpperCase();
    if (!baseCurrency || code === baseCurrency.code.trim().toUpperCase()) return true;
    excluded.push({ month: monthKey(row.date), categoryId: row.category.id, code });
    return false;
  });
  const scale = rows.length || !baseCurrency ? historyScale(rows, baseCurrency) : currencyScale(baseCurrency.code);
  const totals = new Map<string, bigint>();
  const cardTotals = new Map<string, bigint>();
  const categories = new Map<string, Map<string, bigint>>();
  for (const row of rows) {
    const key = monthKey(row.date);
    const amount = budgetActivityContributionOf(row);
    const units = minorUnits(amount, scale);
    if (!Number.isSafeInteger(units) || units / scale !== amount) {
      throw new BudgetHistoryError('Budget activity history unavailable. A recorded amount cannot be represented accurately in its currency.');
    }
    // Keep zero totals for fully refunded months. Missing months have no entry.
    const group = categories.get(row.category.id) ?? new Map<string, bigint>();
    group.set(key, (group.get(key) ?? BigInt(0)) + BigInt(units));
    categories.set(row.category.id, group);
    if (row.sourceType === SourceType.CreditCard) {
      cardTotals.set(key, (cardTotals.get(key) ?? BigInt(0)) + BigInt(units));
    }
    totals.set(key, (totals.get(key) ?? BigInt(0)) + BigInt(units));
  }
  return { totals, cardTotals, categories, scale, rowCount: rows.length, excluded };
}

// Convert only the completed sum. Even a very large purchase followed by a
// refund must give the same result in either order.
export function historyAmount(units: bigint, divisor: number): number {
  if (!Number.isSafeInteger(Number(units))) {
    throw new BudgetHistoryError('Budget activity history unavailable. The total is too large to calculate accurately.');
  }
  return Number(units) / divisor;
}
