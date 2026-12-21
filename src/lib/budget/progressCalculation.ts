import { monthKey } from '@/lib/dateFormatter';
import { rolesOf, spendingContributionOf } from '@/lib/analytics';
import type { Transaction } from '@/models/Transaction';
import type { Currency, BudgetProgress } from '@/types';
import { budgetUnits, budgetAmount, BudgetAmountError } from './allocationMoney';
import { BudgetHistoryError, monthlyActivity } from './historyMoney';
import { budgetMonthDate } from './budgetMonth';
import { addMonths, subMonths } from 'date-fns';

export interface AllocationLike {
  categoryId: string;
  amount: number;
}

export interface PeriodLike {
  allocations: AllocationLike[];
}

export interface ProgressEntry extends Omit<BudgetProgress, 'status'> {
  status: BudgetProgress['status'] | 'fully-used';
}

export function aggregateSpendingByCategory(
  transactions: Transaction[],
  month: string,
): Record<string, number> {
  // General cashback is unallocated; only saved category spending and refunds belong here.
  const spending: Record<string, number> = {};
  for (const t of transactions) {
    if (monthKey(t.date) !== month) continue;
    const roles = rolesOf(t);
    if (!roles.includes('spend') && !roles.includes('spendOffset')) continue;
    const { grossSpend, spendRefunds } = spendingContributionOf(t);
    const categoryId = t.category?.id || 'uncategorized';
    spending[categoryId] = (spending[categoryId] || 0) + grossSpend - spendRefunds;
  }
  return spending;
}

// Compare exact integer units before rounding the displayed percentage.
export function classifyBudgetStatus(
  budgeted: number,
  spent: number,
): ProgressEntry['status'] {
  if (budgeted === 0 && spent !== 0) return 'not-set';
  if (budgeted > 0 && spent > budgeted) return 'over-budget';
  if (budgeted > 0 && spent === budgeted) return 'fully-used';
  if (budgeted > 0 && BigInt(spent) * BigInt(5) >= BigInt(budgeted) * BigInt(4)) return 'warning';
  return 'on-track';
}

// The graph must not make a valid month's figures depend on the quality
// of older imports. Only retry the selected month if the window is invalid.
function trackingHistory(transactions: Transaction[], selected: Date, currency: Currency) {
  const end = addMonths(selected, 1);
  try {
    const history = monthlyActivity(transactions, subMonths(selected, 4), end, currency);
    for (const series of history.categories.values()) {
      for (const units of series.values()) budgetAmount(Number(units), currency);
    }
    return { ...history, trendIssue: '' };
  } catch (error) {
    if (!(error instanceof BudgetHistoryError || error instanceof BudgetAmountError)) throw error;
    const current = monthlyActivity(transactions, selected, end, currency);
    return { ...current, trendIssue: 'Trends are unavailable because earlier amounts cannot be calculated accurately.' };
  }
}

export function computeBudgetProgress(
  period: PeriodLike | null,
  transactions: Transaction[],
  month: string,
  currency: Currency,
) {
  const selected = budgetMonthDate(month);
  const history = trackingHistory(transactions, selected, currency);
  const allocations = new Map(period?.allocations.map(a => [a.categoryId, a.amount]));
  const ids = new Set(allocations.keys());
  for (const [id, months] of history.categories) {
    if (months.has(month)) ids.add(id);
  }
  const progress: ProgressEntry[] = [];
  for (const categoryId of ids) {
    const budgeted = allocations.get(categoryId) ?? 0;
    const limit = budgetUnits(budgeted, currency);
    const used = history.categories.get(categoryId)?.get(month) ?? BigInt(0);
    const spent = budgetAmount(Number(used), currency);
    const remaining = budgetAmount(Number(BigInt(limit) - used), currency);
    const percentUsed = limit ? Math.round(Number(used) / limit * 1000) / 10 : 0;
    const status = classifyBudgetStatus(limit, Number(used));
    progress.push({ categoryId, budgeted, spent, remaining, percentUsed, status });
  }
  return { progress, history };
}

export function computeSummaryTotals(progress: ProgressEntry[], income: number | null, currency: Currency) {
  let allocated = BigInt(0);
  let used = BigInt(0);
  for (const row of progress) {
    allocated += BigInt(budgetUnits(row.budgeted, currency));
    const magnitude = BigInt(budgetUnits(Math.abs(row.spent), currency));
    used += row.spent < 0 ? -magnitude : magnitude;
  }
  return {
    budgeted: budgetAmount(Number(allocated), currency),
    spent: budgetAmount(Number(used), currency),
    remaining: budgetAmount(Number(allocated - used), currency),
    income,
  };
}

export type StatusDisplay = { label: string; className: string };

const STATUS_DISPLAY_MAP: Record<ProgressEntry['status'], StatusDisplay> = {
  'on-track': { label: 'On Track', className: 'bg-green-500/15 text-green-400' },
  'warning': { label: 'Warning', className: 'bg-yellow-500/15 text-yellow-400' },
  'fully-used': { label: 'Fully Used', className: 'bg-blue-500/15 text-blue-400' },
  'over-budget': { label: 'Over', className: 'bg-red-500/15 text-red-400' },
  'not-set': { label: 'No budget', className: 'bg-muted text-muted-foreground' },
};

export function getStatusDisplay(status: ProgressEntry['status']): StatusDisplay {
  return STATUS_DISPLAY_MAP[status];
}

export interface AllocationSummary {
  totalAllocated: number;
  unallocated: number;
  allocPct: number;
  isOverAllocated: boolean;
  validationIssue?: string;
}

export function computeAllocationSummary(
  income: number,
  allocations: Record<string, number>,
  currency: Currency,
): AllocationSummary {
  try {
    const total = budgetUnits(income, currency);
    const allocated = Object.values(allocations).reduce((sum, amount) => sum + BigInt(budgetUnits(amount, currency)), BigInt(0));
    const totalAllocated = budgetAmount(Number(allocated), currency);
    const unallocated = budgetAmount(total - Number(allocated), currency);
    const allocPct = total > 0 ? Math.round((Number(allocated) / total) * 100) : 0;
    return { totalAllocated, unallocated, allocPct, isOverAllocated: allocated > BigInt(total) };
  } catch (error) {
    if (!(error instanceof BudgetAmountError)) throw error;
    return { totalAllocated: NaN, unallocated: NaN, allocPct: 0, isOverAllocated: true, validationIssue: error.message };
  }
}
