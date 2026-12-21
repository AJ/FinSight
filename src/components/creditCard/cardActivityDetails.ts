import { computeCardActivity, type Period } from '@/lib/analytics';
import { SourceType, type Currency, type Transaction } from '@/types';
import { aggregateByCard, cardIdentityOf, filterCCSpendTransactions } from './spendingAggregation';
import { filterByPeriod } from './periodComparison';
import { transactionMoney, monetaryRows, CATEGORY_SPENDING_ROLES, comparableMoney } from '@/lib/analytics/monetaryPresentation';

function moneyByGroup(rows: Transaction[], keyOf: (row: Transaction) => string, base: Currency) {
  const groups = new Map<string, Transaction[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return new Map(Array.from(groups, ([key, members]) => [key, transactionMoney(members, base)] as const));
}

/** Same saved identity and date window as spending, including activity-only cards. */
export function buildCardDetails(transactions: Transaction[], period: Period, baseCurrency: Currency) {
  const rows = filterByPeriod(transactions.filter(row => row.sourceType === SourceType.CreditCard), period.start, period.end);
  const spending = new Map(aggregateByCard(rows, baseCurrency).map(card => [card.key, card]));
  const groups = new Map<string, { label: string; rows: Transaction[] }>();
  for (const row of rows) {
    const identity = cardIdentityOf(row);
    const group = groups.get(identity.key) ?? { label: identity.label, rows: [] };
    group.rows.push(row);
    groups.set(identity.key, group);
  }
  return [...groups.entries()].map(([key, group]) => {
    const spendRows = filterCCSpendTransactions(group.rows);
    const spend = spending.get(key) ?? { key, label: group.label, amount: 0, transactionCount: 0,
      cashback: 0, categoryBreakdown: {}, percentage: null, color: '' };
    const activity = computeCardActivity(group.rows, period);
    const debitReadiness = transactionMoney(group.rows.filter(row => row.isDebit), baseCurrency);
    const creditReadiness = transactionMoney(group.rows.filter(row => row.isCredit), baseCurrency);
    // An empty subtotal has no currency of its own. Only borrow a unit agreed on by this card's activity.
    const billedCurrency = comparableMoney(debitReadiness, creditReadiness)
      ? [debitReadiness, creditReadiness].find(state => state.status === 'ready')?.currency : undefined;

    const categoryRows = monetaryRows(spendRows, CATEGORY_SPENDING_ROLES);
    const categoryMoney = moneyByGroup(categoryRows, row => row.category?.id || 'uncategorized', baseCurrency);
    const { categoryBreakdown, ...summary } = spend;
    const categories = Object.entries(categoryBreakdown).map(([id, amount]) => ({
      id, amount, readiness: categoryMoney.get(id)!,
    })).sort((a, b) => {
      if (a.readiness.status !== 'ready') return b.readiness.status === 'ready' ? 1 : a.id.localeCompare(b.id);
      if (b.readiness.status !== 'ready') return -1;
      return a.readiness.currency.code.localeCompare(b.readiness.currency.code)
        || b.amount - a.amount || a.id.localeCompare(b.id);
    });

    // Reuse the accounting groups without rescanning every transaction for every displayed amount.
    const membership = new Map(activity.breakdown.map(detail => [
      JSON.stringify([detail.direction, detail.subtype, detail.category]), detail.group,
    ]));
    const groupMoney = moneyByGroup(group.rows.filter(row => row.isCredit || row.isDebit), row => {
      const name = membership.get(JSON.stringify([row.type, row.transactionSubType, row.category?.id || '__unknown__']));
      return `${row.type}:${name}`;
    }, baseCurrency);
    return { ...summary, activity, categories, billedCurrency, debitReadiness, creditReadiness,
      spendingReadiness: transactionMoney(spendRows, baseCurrency),
      categorySubtotalReadiness: transactionMoney(categoryRows, baseCurrency),
      cashbackReadiness: transactionMoney(monetaryRows(spendRows, ['cardCashback']), baseCurrency),
      groupMoney,
    };
  }).sort((a, b) => {
    const active = Number(b.transactionCount > 0) - Number(a.transactionCount > 0);
    if (active) return active;
    const aState = a.spendingReadiness, bState = b.spendingReadiness;
    if (aState.status === 'blocked' || bState.status === 'blocked') return aState.status === bState.status ? a.key.localeCompare(b.key) : aState.status === 'blocked' ? 1 : -1;
    const units = (aState.status === 'ready' ? aState.currency.code : baseCurrency.code)
      .localeCompare(bState.status === 'ready' ? bState.currency.code : baseCurrency.code);
    return units || b.amount - a.amount || a.key.localeCompare(b.key);
  });
}

export type CardDetails = ReturnType<typeof buildCardDetails>[number];
