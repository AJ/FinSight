import { SourceType, type Currency, type Transaction } from '@/types';
import { monetaryRows, transactionMoney, SPENDING_ROLES, CATEGORY_SPENDING_ROLES,
  resolvedMoneyCurrency } from '@/lib/analytics/monetaryPresentation';
import { groupTransactions, getGroupKey, getSpendingGroupColor, type GroupedSpending } from '@/lib/creditCard/dimensionalAnalysis';
import { aggregateByMerchant, extractMerchantName } from './spendingAggregation';
import { buildMerchantKey } from '@/lib/categorization/merchantRules';

export function cardSpendingRows(rows: readonly Transaction[]) {
  return monetaryRows(rows, SPENDING_ROLES, SourceType.CreditCard);
}

/** Validate each group before calling its existing accounting aggregator. */
export function prepareSpendingGroups(transactions: Transaction[], dimension: 'category' | 'merchant' | 'country', base: Currency) {
  const selected = monetaryRows(transactions, CATEGORY_SPENDING_ROLES, SourceType.CreditCard);
  const buckets = new Map<string, Transaction[]>();
  for (const row of selected) {
    const key = dimension === 'merchant'
      ? JSON.stringify(['merchant', buildMerchantKey(extractMerchantName(row.description, row.merchant))])
      : getGroupKey(row, dimension);
    const bucket = buckets.get(key) ?? [];
    bucket.push(row);
    buckets.set(key, bucket);
  }
  const readiness = transactionMoney(selected, base);
  const states = new Map([...buckets].map(([key, rows]) => [key, transactionMoney(rows, base)]));
  const groups: GroupedSpending[] = [...buckets].map(([key, rows]) => {
    const state = states.get(key)!;
    // Labels remain inspectable for blocked groups; NaN is never formatted or charted.
    if (dimension === 'merchant') {
      const result = state.status === 'blocked' ? null : aggregateByMerchant(rows, rows.length)[0];
      return { key, label: result?.name ?? extractMerchantName(rows[0].description, rows[0].merchant),
        amount: result?.amount ?? NaN, transactionCount: rows.length, percentage: null,
        color: getSpendingGroupColor(`merchant:${key}`) };
    }
    const result = state.status === 'blocked' ? null : groupTransactions(rows, dimension, undefined, resolvedMoneyCurrency(state, base))[0];
    return result ?? { key, label: key, amount: NaN, transactionCount: rows.length, percentage: null,
      color: getSpendingGroupColor(`${dimension}:${key}`) };
  });
  const total = readiness.status === 'blocked' ? NaN : groups.reduce((sum, group) => sum + group.amount, 0);
  const sharesAvailable = total > 0 && groups.every(group => group.amount >= 0);
  groups.forEach(group => { group.percentage = sharesAvailable ? group.amount / total * 100 : null; });
  return { groups, states, readiness, currency: resolvedMoneyCurrency(readiness, base) };
}
