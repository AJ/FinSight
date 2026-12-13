import { describe, expect, it } from 'vitest';
import { makeTransaction, makeCategory } from '@tests/unit/factories';
import { SourceType, type Currency } from '@/types';
import { monetaryRows, transactionMoney, formatCheckedMoney, comparableMoney, comparisonMoneyCurrency,
  SPENDING_ROLES, BANK_FLOW_ROLES } from '@/lib/analytics/monetaryPresentation';

const INR: Currency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const USD: Currency = { code: 'USD', symbol: '$', name: 'US Dollar' };
const purchase = (amount = 10, currency = INR) => makeTransaction({ amount, currency, localCurrency: currency.code,
  transactionSubType: 'purchase', category: makeCategory('groceries'), sourceType: SourceType.CreditCard, date: '2025-11-15' });

describe('monetary presentation selects units, never converts or reclassifies', () => {
  it('uses the exact inclusive period, source and central role subset', () => {
    const period = { start: new Date(2025, 10, 1), end: new Date(2025, 10, 30, 23, 59, 59, 999) };
    const first = purchase().cloneWith({ date: period.start.toISOString() });
    const last = purchase().cloneWith({ date: period.end.toISOString() });
    const rows = [first, last, purchase().cloneWith({ date: new Date(period.end.getTime() + 1).toISOString() }),
      purchase().cloneWith({ sourceType: SourceType.Bank })];
    expect(monetaryRows(rows, SPENDING_ROLES, SourceType.CreditCard, period)).toEqual([first, last]);
  });
  it('retains a zero contributing amount and blocks its conflicting currency', () => {
    const state = transactionMoney(monetaryRows([purchase(100), purchase(0, USD)], SPENDING_ROLES), INR);
    expect(state.status).toBe('blocked');
    expect(formatCheckedMoney(100, state, INR)).toBe('Not available');
  });
  it('does not let excluded own transfers or card purchases block bank flow', () => {
    const rows = [purchase(100, USD), purchase(10).cloneWith({ sourceType: SourceType.Bank }),
      purchase(1000, USD).cloneWith({ sourceType: SourceType.Bank, transactionSubType: 'self_transfer' })];
    const selected = monetaryRows(rows, BANK_FLOW_ROLES, SourceType.Bank);
    expect(selected).toHaveLength(1);
    expect(transactionMoney(selected, INR)).toMatchObject({ status: 'ready', currency: { code: 'INR' } });
  });
  it('resolves missing units using the base without changing saved input', () => {
    const transaction = purchase();
    Object.defineProperty(transaction, 'localCurrency', { value: undefined });
    expect(transactionMoney([transaction], USD)).toMatchObject({ status: 'ready', currency: { code: 'USD' } });
    expect(transaction.localCurrency).toBeUndefined();
  });
  it('allows zero empty scopes to use the nonempty comparison units', () => {
    const empty = transactionMoney([], INR), usd = transactionMoney([purchase(10, USD)], INR);
    expect(comparableMoney(empty, usd)).toBe(true);
    expect(comparisonMoneyCurrency(empty, usd, INR).code).toBe('USD');
    expect(comparableMoney(transactionMoney([purchase()], INR), usd)).toBe(false);
  });
  it('keeps invalid contributing amounts blocked rather than replacing them with zero', () => {
    const invalid = purchase();
    Object.defineProperty(invalid, 'amount', { value: Infinity });
    const state = transactionMoney(monetaryRows([invalid], SPENDING_ROLES), INR);
    expect(state.status).toBe('blocked');
    expect(formatCheckedMoney(0, state, INR)).toBe('Not available');
  });
});
