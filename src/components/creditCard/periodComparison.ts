import { format, subMonths, startOfMonth, endOfMonth, eachMonthOfInterval } from "date-fns";
import type { Transaction, Currency } from "@/types";
import { SourceType } from "@/types";
import { currencyDecimalPlaces } from '@/lib/currencyPrecision';
import { filterCCSpendTransactions } from './spendingAggregation';
import { hasRole, spendingContributionOf, type MonetaryInputReadiness } from "@/lib/analytics";
import { computeChangePercent } from '@/lib/analytics/comparison';
import { transactionMoney, comparableMoney } from '@/lib/analytics/monetaryPresentation';

export const CARD_SPENDING_PERIOD_MONTHS: readonly number[] = [1, 3, 6, 12];

export interface PeriodData {
  total: number;
  cashback: number;
  byCategory: Map<string, number>;
  rows: Transaction[];
  money: MonetaryInputReadiness;
  categoryMoney: Map<string, MonetaryInputReadiness>;
  cashbackMoney: MonetaryInputReadiness;
}

export interface PeriodRange {
  start: Date;
  end: Date;
}

export interface PeriodComparisonResult {
  currentPeriod: PeriodRange;
  previousPeriod: PeriodRange;
  currentData: PeriodData;
  previousData: PeriodData;
  amountChange: number | null;
  change: number | null;
  sortedCategories: string[];
  currentTransactionCount: number;
  previousTransactionCount: number;
}

/** Calendar months within imported card history, including gaps without transactions. */
export function getComparisonMonths(transactions: Transaction[], statementDates: Date[] = []): Date[] {
  const dates = transactions.filter(t => t.sourceType === SourceType.CreditCard && Number.isFinite(t.date.getTime()))
    .map(t => t.date.getTime());
  for (const date of statementDates) {
    if (Number.isFinite(date.getTime())) dates.push(date.getTime());
  }
  if (dates.length === 0) return [];
  let earliest = dates[0];
  let latest = dates[0];
  for (const date of dates) {
    earliest = Math.min(earliest, date);
    latest = Math.max(latest, date);
  }
  return eachMonthOfInterval({ start: new Date(earliest), end: new Date(latest) }).reverse();
}

export function computePeriodRanges(
  months: number,
  referenceDate: Date = new Date(),
): { current: PeriodRange; previous: PeriodRange } {
  if (!Number.isInteger(months) || months <= 0 || !Number.isFinite(referenceDate.getTime())) {
    throw new Error('Period comparison requires a positive whole number of months and a valid reference date');
  }
  const currentEnd = endOfMonth(referenceDate);
  const currentStart = startOfMonth(subMonths(referenceDate, months - 1));
  const previousEnd = endOfMonth(subMonths(referenceDate, months));
  const previousStart = startOfMonth(subMonths(referenceDate, months * 2 - 1));

  return {
    current: { start: currentStart, end: currentEnd },
    previous: { start: previousStart, end: previousEnd },
  };
}

export function filterByPeriod(
  transactions: Transaction[],
  start: Date,
  end: Date,
): Transaction[] {
  return transactions.filter((t) => {
    return t.date >= start && t.date <= end;
  });
}

// Sum billed minor units so a full refund cancels the purchases exactly.
function minorUnits(value: number, scale: number) {
  return Math.sign(value) * Math.round(Math.abs(value) * scale);
}

export function spendingChange(current: number, previous: number, currency: Currency) {
  const scale = 10 ** currencyDecimalPlaces(currency.code);
  const now = minorUnits(current, scale);
  const before = minorUnits(previous, scale);
  return { amount: (now - before) / scale, percent: computeChangePercent(now, before) };
}

export function aggregateByCategory(transactions: Transaction[], baseCurrency?: Currency): PeriodData {
  const rows = filterCCSpendTransactions(transactions);
  const byCategory = new Map<string, number>();
  const categoryMoney = new Map<string, MonetaryInputReadiness>();
  const buckets = new Map<string, Transaction[]>();
  const cashbackRows: Transaction[] = [];
  for (const row of rows) {
    if (hasRole(row, 'cardCashback')) {
      cashbackRows.push(row);
      continue;
    }
    const key = row.category?.id || 'uncategorized';
    const bucket = buckets.get(key) ?? [];
    bucket.push(row);
    buckets.set(key, bucket);
  }

  // A mixed total must not hide categories with a single billed currency.
  const base = baseCurrency ?? rows[0]?.localCurrency;
  const money = transactionMoney(rows, base);
  const cashbackMoney = transactionMoney(cashbackRows, base);
  const scaleFor = (state: MonetaryInputReadiness) =>
    state.status === 'ready' ? 10 ** currencyDecimalPlaces(state.currency.code) : 1;
  const cashbackScale = scaleFor(cashbackMoney);
  const deduction = cashbackMoney.status === 'blocked' ? NaN : cashbackRows.reduce(
    (sum, row) => sum + minorUnits(spendingContributionOf(row).cardCashback, cashbackScale), 0);
  let net = money.status === 'blocked' ? NaN : -deduction;
  for (const [key, group] of buckets) {
    const state = transactionMoney(group, base);
    categoryMoney.set(key, state);
    const scale = scaleFor(state);
    const subtotal = state.status === 'blocked' ? NaN : group.reduce((sum, row) => {
      const { grossSpend, spendRefunds } = spendingContributionOf(row);
      return sum + minorUnits(grossSpend - spendRefunds, scale);
    }, 0);
    byCategory.set(key, subtotal / scale);
    if (money.status === 'ready') net += subtotal;
  }
  return { total: net === 0 ? 0 : net / scaleFor(money), byCategory, cashback: deduction / cashbackScale,
    rows, money, categoryMoney, cashbackMoney };
}

export function getSortedCategoriesByCurrentSpend(
  current: Pick<PeriodData, 'byCategory'>,
  previous: Pick<PeriodData, 'byCategory'>,
): string[] {
  const cats = new Set([...current.byCategory.keys(), ...previous.byCategory.keys()]);
  return Array.from(cats).sort((a, b) => {
    const currentA = current.byCategory.get(a) || 0;
    const currentB = current.byCategory.get(b) || 0;
    return currentB - currentA || a.localeCompare(b);
  });
}

export function formatPeriodLabel(start: Date, end: Date): string {
  if (start.getMonth() === end.getMonth() && start.getFullYear() === end.getFullYear()) {
    return format(start, "MMM yyyy");
  }
  return `${format(start, "MMM yyyy")} - ${format(end, "MMM yyyy")}`;
}

export function computePeriodComparison(
  transactions: Transaction[],
  months: number,
  referenceDate: Date = new Date(),
  baseCurrency?: Currency,
): PeriodComparisonResult {
  const { current, previous } = computePeriodRanges(months, referenceDate);
  const currentData = aggregateByCategory(filterByPeriod(transactions, current.start, current.end), baseCurrency);
  const previousData = aggregateByCategory(filterByPeriod(transactions, previous.start, previous.end), baseCurrency);
  const change = currentData.money.status === 'ready' && previousData.money.status === 'ready' &&
    comparableMoney(currentData.money, previousData.money)
    ? spendingChange(currentData.total, previousData.total, currentData.money.currency) : null;
  const sortedCategories = getSortedCategoriesByCurrentSpend(currentData, previousData);

  return {
    currentPeriod: current,
    previousPeriod: previous,
    currentData,
    previousData,
    change: change?.percent ?? null,
    amountChange: change?.amount ?? null,
    sortedCategories,
    currentTransactionCount: currentData.rows.length,
    previousTransactionCount: previousData.rows.length,
  };
}
