import {
  format,
  startOfMonth,
  startOfWeek,
  endOfWeek,
  differenceInWeeks,
  addWeeks,
  endOfMonth,
} from 'date-fns';
import { computeFlowMetrics } from '@/lib/analytics';
import type { Transaction } from '@/models/Transaction';
import { SourceType } from '@/models/SourceType';

export interface TrendPeriod {
  start: Date;
  end: Date;
  label: string;
}

export interface TrendData {
  labels: string[];
  incomeByPeriod: number[];
  expensesByPeriod: number[];
  isWeekly: boolean;
}

/** Describe the plotted buckets, including the monthly cap and complete weekly boundaries. */
export function formatTrendRange(periods: readonly TrendPeriod[], isWeekly: boolean): string | null {
  const first = periods[0];
  const last = periods[periods.length - 1];
  if (!first || !last) return null;
  const pattern = isWeekly ? 'd MMM yyyy' : 'MMM yyyy';
  const start = format(first.start, pattern);
  const end = format(last.end, pattern);
  return start === end ? start : `${start} – ${end}`;
}

export function shouldUseWeeklyPeriods(firstDate: Date, lastDate: Date): boolean {
  return differenceInWeeks(lastDate, firstDate) + 1 <= 7;
}

export function buildWeeklyPeriods(firstDate: Date, lastDate: Date): TrendPeriod[] {
  const periods: TrendPeriod[] = [];
  let current = startOfWeek(firstDate, { weekStartsOn: 1 });
  const end = startOfWeek(lastDate, { weekStartsOn: 1 });

  while (current <= end) {
    const weekEnd = endOfWeek(current, { weekStartsOn: 1 });
    periods.push({
      start: current,
      end: weekEnd,
      label: format(current, 'MMM d'),
    });
    current = addWeeks(current, 1);
  }

  return periods;
}

export function buildMonthlyPeriods(
  firstDate: Date,
  lastDate: Date,
  maxMonths: number = 12,
): TrendPeriod[] {
  const firstMonth = startOfMonth(firstDate);
  const lastMonth = startOfMonth(lastDate);

  const months: TrendPeriod[] = [];
  let current = firstMonth;
  while (current <= lastMonth) {
    const monthEnd = endOfMonth(current);
    months.push({
      start: new Date(current),
      end: monthEnd,
      label: format(current, 'MMM yyyy'),
    });
    current = new Date(current.getFullYear(), current.getMonth() + 1, 1);
  }

  if (maxMonths <= 0) return [];
  return months.length > maxMonths ? months.slice(-maxMonths) : months;
}

export function aggregateByPeriod(
  transactions: Transaction[],
  periods: TrendPeriod[],
): { incomeByPeriod: number[]; expensesByPeriod: number[] } {
  const incomeByPeriod: number[] = [];
  const expensesByPeriod: number[] = [];

  for (const period of periods) {
    const flow = computeFlowMetrics(transactions, period, 'bank');
    // Compatibility field names; values are full bank receipts/payments, not earnings/consumption.
    incomeByPeriod.push(flow.inflow);
    expensesByPeriod.push(flow.outflow);
  }

  return { incomeByPeriod, expensesByPeriod };
}

export function buildTrendScope(transactions: Transaction[]) {
  const bankTransactions = transactions.filter(t => t.sourceType === SourceType.Bank && Number.isFinite(t.date.getTime()));
  if (bankTransactions.length === 0) {
    return { rows: [], periods: [] as TrendPeriod[], isWeekly: false };
  }

  // Copy before sorting — the store's array is shared and must not be reordered in place.
  // Transaction.date is a valid Date by the store's ingest invariant, so it's used directly.
  const sorted = [...bankTransactions].sort(
    (a, b) => a.date.getTime() - b.date.getTime(),
  );

  const firstDate = sorted[0].date;
  const lastDate = sorted[sorted.length - 1].date;
  const isWeekly = shouldUseWeeklyPeriods(firstDate, lastDate);

  const periods = isWeekly
    ? buildWeeklyPeriods(firstDate, lastDate)
    : buildMonthlyPeriods(firstDate, lastDate);

  const rows = sorted.filter(row => row.date >= periods[0].start && row.date <= periods[periods.length - 1].end);
  return { rows, periods, isWeekly };
}

export function buildTrendData(transactions: Transaction[]): TrendData {
  const { rows, periods, isWeekly } = buildTrendScope(transactions);

  const { incomeByPeriod, expensesByPeriod } = aggregateByPeriod(rows, periods);

  return {
    labels: periods.map((p) => p.label),
    incomeByPeriod,
    expensesByPeriod,
    isWeekly,
  };
}
