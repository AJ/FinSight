import type { Currency, Transaction } from '@/types';
import { formatCurrency } from '@/lib/currencyFormatter';
import { checkMonetaryInputs, type MonetaryInputReadiness } from './inputs';
import { rolesOf, type MetricRole } from './routing';
import type { Period } from './aggregation';

export const SPENDING_ROLES: readonly MetricRole[] = ['spend', 'spendOffset', 'cardCashback'];
export const CATEGORY_SPENDING_ROLES: readonly MetricRole[] = ['spend', 'spendOffset'];
export const BANK_FLOW_ROLES: readonly MetricRole[] = ['inflow', 'outflow'];

/** Presentation units only. Accounting contributions remain owned by central routing/aggregation. */
export function monetaryRows(rows: readonly Transaction[], roles?: readonly MetricRole[], source?: Transaction['sourceType'], period?: Period) {
  return rows.filter(row => {
    const date = row.date instanceof Date ? row.date : new Date(row.date);
    return Number.isFinite(date.getTime()) && (!period || (date >= period.start && date <= period.end)) &&
      (!source || row.sourceType === source) && (!roles || rolesOf(row).some(role => roles.includes(role)));
  });
}

export function transactionMoney(rows: readonly Transaction[], base: Currency): MonetaryInputReadiness {
  return checkMonetaryInputs(rows.map(row => ({ id: row.id, amount: row.amount, currency: row.localCurrency })), base);
}

export function resolvedMoneyCurrency(readiness: MonetaryInputReadiness, base: Currency): Currency {
  return readiness.status === 'ready' ? readiness.currency : base;
}

export function formatCheckedMoney(amount: number, readiness: MonetaryInputReadiness, base: Currency, showSign = true) {
  return readiness.status === 'blocked' ? 'Not available' : formatCurrency(amount, resolvedMoneyCurrency(readiness, base), showSign);
}

export function moneyIssue(readiness: MonetaryInputReadiness): string | null {
  if (readiness.status !== 'blocked') return null;
  return readiness.issues.some(issue => issue.kind === 'mixed_currencies')
    ? `Cannot combine billed currencies (${readiness.codes.join(', ')}). No conversion applied.`
    : 'An amount or billed currency is missing or invalid. This total cannot be calculated.';
}

/** An empty contribution set is unit-neutral; it does not turn a recorded zero into a conflict. */
export function comparableMoney(...states: MonetaryInputReadiness[]) {
  if (states.some(state => state.status === 'blocked')) return false;
  return new Set(states.flatMap(state => state.status === 'ready' ? [state.currency.code] : [])).size <= 1;
}

export function comparisonMoneyCurrency(a: MonetaryInputReadiness, b: MonetaryInputReadiness, base: Currency) {
  return a.status === 'ready' ? a.currency : resolvedMoneyCurrency(b, base);
}
