import type { Currency, Transaction } from '@/types';
import { hasRole, spendingContributionOf } from '@/lib/analytics';
import { transactionMoney, resolvedMoneyCurrency } from '@/lib/analytics/monetaryPresentation';
import { spendingGroup, type GroupedSpending, type GroupingDimension } from '@/lib/creditCard/dimensionalAnalysis';
import { filterCCSpendTransactions, netSpending, sumChecked } from './spendingAggregation';

export function prepareSpendingGroups(transactions: Transaction[], dimension: GroupingDimension, base: Currency) {
  const selected = filterCCSpendTransactions(transactions);
  const cashbackRows: Transaction[] = [];
  const grouped: Transaction[] = [];
  const buckets = new Map<string, { group: ReturnType<typeof spendingGroup>; rows: Transaction[] }>();
  for (const row of selected) {
    if (hasRole(row, 'cardCashback')) {
      cashbackRows.push(row);
      continue;
    }
    grouped.push(row);
    const group = spendingGroup(row, dimension);
    const bucket = buckets.get(group.key);
    if (!bucket) buckets.set(group.key, { group, rows: [row] });
    else {
      // Choose a consistent spelling when merchant names differ only in case.
      if (group.label.localeCompare(bucket.group.label) < 0) bucket.group.label = group.label;
      bucket.rows.push(row);
    }
  }

  const readiness = transactionMoney(grouped, base);
  const currency = resolvedMoneyCurrency(readiness, base);
  const states = new Map<string, ReturnType<typeof transactionMoney>>();
  const groups: GroupedSpending[] = [];
  for (const [key, { group, rows }] of buckets) {
    const state = transactionMoney(rows, base);
    states.set(key, state);
    groups.push({ ...group, transactionCount: rows.length, amount: sumChecked(rows, state, netSpending), percentage: null });
  }
  const groupedTotal = sumChecked(groups, readiness, group => group.amount);
  if (groupedTotal > 0 && groups.every(group => group.amount >= 0)) {
    for (const group of groups) group.percentage = group.amount / groupedTotal * 100;
  }
  groups.sort((a, b) => b.amount - a.amount || a.label.localeCompare(b.label) || a.key.localeCompare(b.key));
  const cashbackReadiness = transactionMoney(cashbackRows, base);
  const cashback = sumChecked(cashbackRows, cashbackReadiness, row => spendingContributionOf(row).cardCashback);
  const netReadiness = cashbackRows.length ? transactionMoney(selected, base) : readiness;
  const total = sumChecked([groupedTotal, -cashback], netReadiness, amount => amount);
  return { groups, states, readiness, currency, groupedTotal, groupedCount: grouped.length,
    cashbackReadiness, cashback, cashbackCount: cashbackRows.length, netReadiness, total };
}
