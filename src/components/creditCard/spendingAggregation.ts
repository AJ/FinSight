import type { Transaction, Currency } from '@/types';
import { SourceType } from '@/models/SourceType';
import { hasRole, spendingContributionOf, type MonetaryInputReadiness } from '@/lib/analytics';
import { monetaryRows, SPENDING_ROLES, transactionMoney } from '@/lib/analytics/monetaryPresentation';
import { sumCurrency } from '@/lib/currencyPrecision';
import { format, startOfMonth, subMonths, differenceInCalendarMonths } from 'date-fns';

export interface CardDataPoint {
  key: string;
  label: string;
  amount: number;
  percentage: number | null;
  color: string;
  transactionCount: number;
  cashback: number;
  categoryBreakdown: Record<string, number>;
}

const COLORS = [
  "oklch(0.65 0.185 45)",
  "oklch(0.65 0.15 220)",
  "oklch(0.68 0.14 150)",
  "oklch(0.75 0.15 70)",
  "oklch(0.70 0.15 300)",
  "oklch(0.60 0.12 180)",
];

export function filterCCSpendTransactions(transactions: readonly Transaction[]) {
  return monetaryRows(transactions, SPENDING_ROLES, SourceType.CreditCard);
}

export function netSpending(row: Transaction) {
  const { grossSpend, spendRefunds, cardCashback } = spendingContributionOf(row);
  return grossSpend - spendRefunds - cardCashback;
}

// Never combine incompatible units. A blocked total can still have usable
// category or cashback amounts, each checked against its own contributors.
export function sumChecked<T>(rows: readonly T[], state: MonetaryInputReadiness, amount: (row: T) => number) {
  if (state.status === 'empty') return 0;
  return state.status === 'blocked' ? NaN : sumCurrency(rows, state.currency.code, amount);
}

/** Saved identity only; the unknown bucket need not represent one physical card. */
export function cardIdentityOf(txn: Transaction): { key: string; label: string } {
  const known = typeof txn.cardIssuer === 'string' && typeof txn.cardLastFour === 'string'
    && Boolean(txn.cardIssuer && txn.cardLastFour);
  return { key: known ? JSON.stringify([txn.cardIssuer, txn.cardLastFour]) : '__unknown_card',
    label: known ? `${txn.cardIssuer} ****${txn.cardLastFour}` : 'Unknown card' };
}

export function aggregateByCard(transactions: Transaction[], base?: Currency): CardDataPoint[] {
  const { rows, total } = prepareCardSpend(transactions, base);
  const currency = base ?? rows[0]?.localCurrency;
  const buckets = new Map<string, { label: string; members: Transaction[] }>();
  for (const row of rows) {
    const { key, label } = cardIdentityOf(row);
    const bucket = buckets.get(key) ?? { label, members: [] };
    bucket.members.push(row);
    buckets.set(key, bucket);
  }
  const cards = [...buckets.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([key, { label, members }], index) => {
      const groups = new Map<string, Transaction[]>();
      const rewards: Transaction[] = [];
      for (const row of members) {
        if (hasRole(row, 'cardCashback')) {
          rewards.push(row);
          continue;
        }
        const id = row.category?.id || 'uncategorized';
        const group = groups.get(id) ?? [];
        group.push(row);
        groups.set(id, group);
      }
      const state = transactionMoney(members, currency);
      const categoryBreakdown = Object.fromEntries([...groups].map(([id, group]) =>
        [id, sumChecked(group, transactionMoney(group, currency), netSpending)]));
      return { key, label, state, categoryBreakdown, amount: sumChecked(members, state, netSpending),
        transactionCount: members.length, color: COLORS[index % COLORS.length],
        cashback: sumChecked(rewards, transactionMoney(rewards, currency), row => spendingContributionOf(row).cardCashback) };
    });
  const sharesAvailable = total > 0 && cards.every(card => card.amount >= 0);
  return cards.map(({ state, ...card }) => ({
    ...card, percentage: sharesAvailable && state.status === 'ready' ? Math.round(card.amount / total * 100) : null,
  })).sort((a, b) => b.amount - a.amount || a.key.localeCompare(b.key));
}

export function computeMonthlyTrend(transactions: Transaction[], months: number, end: Date, base?: Currency) {
  if (!Number.isInteger(months) || months <= 0 || !Number.isFinite(end.getTime())) {
    throw new Error('Monthly trend requires positive whole months and a valid reference date');
  }
  const start = subMonths(startOfMonth(end), months - 1);
  const buckets = Array.from({ length: months }, () => [] as Transaction[]);
  for (const row of filterCCSpendTransactions(transactions)) {
    buckets[differenceInCalendarMonths(row.date, start)]?.push(row);
  }
  // A missing month stays on the axis. Only actual activity can net to zero.
  return buckets.map((rows, index) => ({
    month: format(subMonths(end, months - 1 - index), 'MMM yyyy'),
    amount: rows.length ? sumChecked(rows, transactionMoney(rows, base ?? rows[0].localCurrency), netSpending) : null,
  }));
}

export function prepareCardSpend(transactions: Transaction[], base?: Currency) {
  const rows = filterCCSpendTransactions(transactions);
  const readiness = transactionMoney(rows, base ?? rows[0]?.localCurrency);
  return { rows, readiness, total: sumChecked(rows, readiness, netSpending) };
}
