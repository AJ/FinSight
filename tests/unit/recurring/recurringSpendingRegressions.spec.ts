import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { detectRecurringPayments, groupTransactionsByMerchant, merchantsMatch, normalizeMerchantName, predictNextDate } from '@/lib/recurring/detector';
import { spendingEvents } from '../analytics/spendingEventFixture';
import { useRecurringStore } from '@/lib/store/recurringStore';
import { makeTransaction } from '../factories';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { savedEditOf } from '@/lib/services/transactionEdit';

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 9, 26, 12) });
  useRecurringStore.getState().clearAll();
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

function pair(merchant: string, first: number, second: number) {
  return [first, second].map((amount, i) => makeTransaction({
    id: `${merchant}-${i}`, merchant, description: merchant, amount,
    date: new Date(2026, 8 + i, 5), transactionSubType: 'purchase',
  }));
}

it.each(['Netflix', 'Google Cloud', 'Acme Monthly', 'Pineapple', 'Acme', 'தமிழ் சேவை'])(
  'scores the payment history independently of the label %s', merchant => {
    const regular = detectRecurringPayments(pair(merchant, 100, 100));
    expect(regular).toHaveLength(1);
    expect(regular[0].confidence).toBeCloseTo(0.95);
    expect(detectRecurringPayments(pair(merchant, 91, 109))).toHaveLength(1);
    // At exactly 10% variation the score is 0.65, below the 0.70 threshold.
    expect(detectRecurringPayments(pair(merchant, 90, 110))).toHaveLength(0);
  });

it('does not infer a schedule across different labels even with equal monthly amounts', () => {
  const rows = pair('Acme', 100, 100);
  rows[0] = rows[0].cloneWith({ merchant: 'Acme Subscription' });
  expect(groupTransactionsByMerchant(rows)).toHaveLength(2);
  expect(detectRecurringPayments(rows)).toHaveLength(0);
  expect(detectRecurringPayments([...rows].reverse())).toHaveLength(0);
});

it('detects independent prices for merchants distinguished only by Billing', () => {
  const rows = [...pair('Acme', 100, 100), ...pair('Acme Billing', 200, 200)];
  for (const order of [rows, [...rows].reverse()]) {
    expect(detectRecurringPayments(order).map(p => [p.merchantName, p.amount, p.occurrenceCount]))
      .toEqual([['Acme Billing', 200, 2], ['Acme', 100, 2]]);
  }
});

it('does not award a bonus when only the description supplies the merchant name', () => {
  const rows = pair('Cloud Hosting', 90, 110).map(row => row.cloneWith({ merchant: undefined }));
  expect(rows[0].merchant).toBeFalsy();
  expect(groupTransactionsByMerchant(rows)).toHaveLength(1);
  expect(detectRecurringPayments(rows)).toHaveLength(0);
});

it('preserves Auto when grouping, matching and excluding merchants', () => {
  expect(normalizeMerchantName('Acme Auto Ltd')).toBe('acme auto ltd');
  expect(merchantsMatch('Acme Auto', 'Acme')).toBe(false);
  expect(merchantsMatch('Acme Auto', 'Acme Auto Subscription')).toBe(false);
  const rows = [...pair('Acme Auto', 100, 100), ...pair('Acme', 200, 200)];
  expect(groupTransactionsByMerchant(rows).map(group => group.transactions.length)).toEqual([2, 2]);
  const store = useRecurringStore.getState();
  store.scanTransactions(rows);
  expect(store.getTotalMonthlyRecurring()).toBe(300);
  const auto = useRecurringStore.getState().recurringPayments.find(p => p.merchantName === 'Acme Auto' && p.isActive);
  if (!auto) throw new Error('Acme Auto was not detected');
  store.markAsNotRecurring(auto.id, auto.merchantName);
  store.scanTransactions(rows, { force: true });
  expect(useRecurringStore.getState().recurringPayments).toMatchObject([
    { merchantName: 'Acme', isActive: true, amount: 200 },
  ]);
  expect(store.getTotalMonthlyRecurring()).toBe(200);
});

it.each(['किराना सेवा', 'தமிழ் சேவை', '食料品店', 'مشتريات شهرية'])('keeps a recurring merchant written as %s', merchant => {
  const rows = [7, 8, 9].map(month => makeTransaction({ id: `${merchant}-${month}`, merchant,
    description: merchant, amount: 100, date: new Date(2026, month, 10), transactionSubType: 'purchase' }));
  expect(detectRecurringPayments(rows)).toHaveLength(1);
  expect(detectRecurringPayments(rows)[0].merchantName).toBe(merchant);
  useRecurringStore.getState().scanTransactions(rows);
  const payment = useRecurringStore.getState().recurringPayments[0];
  expect(payment).toBeDefined();
  useRecurringStore.getState().markAsNotRecurring(payment.id, payment.merchantName);
  useRecurringStore.getState().scanTransactions(rows);
  expect(useRecurringStore.getState().recurringPayments).toHaveLength(0);
});

it('preserves combining marks and canonical equivalents without merging different services', () => {
  expect(merchantsMatch('Café service', 'Cafe\u0301 service')).toBe(true);
  expect(merchantsMatch('किराना सेवा', 'किराना सेवा प्रीमियम')).toBe(false);
  expect(normalizeMerchantName('தமிழ் சேவை')).toBe('தமிழ் சேவை');
});

it('refreshes a previously scanned recurring amount after a saved edit and retains exclusions', () => {
  const rows = [7, 8, 9].map(month => makeTransaction({ id: `refresh-${month}`, merchant: 'Netflix',
    description: 'Netflix membership', amount: 100, date: new Date(2026, month, 10), transactionSubType: 'purchase' }));
  useTransactionStore.setState({ transactions: rows });
  useRecurringStore.getState().scanTransactions(rows);
  expect(useRecurringStore.getState().getTotalMonthlyRecurring()).toBe(100);
  useTransactionStore.getState().editTransaction(rows[2], { ...savedEditOf(rows[2]), amount: 110 });
  expect(useRecurringStore.getState().getTotalMonthlyRecurring()).toBe(110);
  const payment = useRecurringStore.getState().recurringPayments[0];
  useRecurringStore.getState().markAsNotRecurring(payment.id, payment.merchantName);
  const current = useTransactionStore.getState().transactions[2];
  useTransactionStore.getState().editTransaction(current, { ...savedEditOf(current), amount: 105 });
  expect(useRecurringStore.getState().recurringPayments).toHaveLength(0);
});

function monthlySeries() {
  return [7, 8, 9].map(month => makeTransaction({ id: `series-${month}`, merchant: 'किराना सेवा',
    description: 'किराना सेवा', amount: 100, date: new Date(2026, month, 10), transactionSubType: 'purchase' }));
}

it('imports, reclassification, deletion and clearing all invalidate recurring results through the ledger', () => {
  const rows = monthlySeries();
  useTransactionStore.setState({ transactions: [] });
  useTransactionStore.getState().addTransactions(rows.slice(0, 2));
  expect(useRecurringStore.getState().recurringPayments[0].occurrenceCount).toBe(2);
  useTransactionStore.getState().addTransactions([rows[2].cloneWith({ amount: 110 })]);
  expect(useRecurringStore.getState().getTotalMonthlyRecurring()).toBe(110);
  const current = useTransactionStore.getState().transactions[2];
  useTransactionStore.getState().editTransaction(current, { ...savedEditOf(current), transactionSubType: 'debt', category: 'cc_bill_payment' });
  expect(useRecurringStore.getState().getTotalMonthlyRecurring()).toBe(100);
  useTransactionStore.getState().deleteTransaction(rows[1].id);
  expect(useRecurringStore.getState().recurringPayments).toHaveLength(0);
  useTransactionStore.getState().clearAll();
  expect(useRecurringStore.getState().getTotalMonthlyRecurring()).toBe(0);
});

it('does not repeat detection for flag writes, identical UI scans or page revisits', () => {
  useTransactionStore.setState({ transactions: monthlySeries() });
  const payments = useRecurringStore.getState().recurringPayments;
  useRecurringStore.getState().scanTransactions(useTransactionStore.getState().transactions);
  useTransactionStore.setState(state => ({ transactions: state.transactions.map(row => row.cloneWith({ anomalyDismissed: true })) }));
  useRecurringStore.getState().scanTransactions(useTransactionStore.getState().transactions);
  expect(useRecurringStore.getState().recurringPayments).toBe(payments);
});

it('rehydration rejects stale cached amounts while preserving a saved merchant exclusion', async () => {
  const rows = monthlySeries();
  useTransactionStore.setState({ transactions: rows });
  const payment = useRecurringStore.getState().recurringPayments[0];
  const data = JSON.parse(localStorage.getItem('recurring-storage') ?? 'null');
  localStorage.setItem('recurring-storage', JSON.stringify({ ...data, state: { ...data.state,
    recurringPayments: [{ ...payment, amount: 9999 }] } }));
  await useRecurringStore.persist.rehydrate();
  expect(useRecurringStore.getState().getTotalMonthlyRecurring()).toBe(100);
  const refreshed = useRecurringStore.getState().recurringPayments[0];
  useRecurringStore.getState().markAsNotRecurring(refreshed.id, refreshed.merchantName);
  await useRecurringStore.persist.rehydrate();
  expect(useRecurringStore.getState().recurringPayments).toHaveLength(0);
});

it('a failed ledger save rolls recurring amounts back with the source values', () => {
  const rows = monthlySeries();
  useTransactionStore.setState({ transactions: rows });
  const normalWrite = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, key, value) {
    if (key === 'transaction-storage') throw new DOMException('Quota boundary', 'QuotaExceededError');
    return normalWrite.call(this, key, value);
  });
  expect(() => useTransactionStore.getState().editTransaction(rows[2], { ...savedEditOf(rows[2]), amount: 110 })).toThrow(/previous values were restored/);
  expect(useTransactionStore.getState().transactions[2].amount).toBe(100);
  expect(useRecurringStore.getState().getTotalMonthlyRecurring()).toBe(100);
});

it('a recurring-storage failure exposes unavailable totals and an explicit rescan recovers', () => {
  useTransactionStore.setState({ transactions: monthlySeries() });
  const original = Storage.prototype.setItem;
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, key, value) {
    if (key === 'recurring-storage') throw new DOMException('Quota boundary', 'QuotaExceededError');
    return original.call(this, key, value);
  });
  const row = useTransactionStore.getState().transactions[2];
  useTransactionStore.getState().editTransaction(row, { ...savedEditOf(row), amount: 110 });
  expect(useTransactionStore.getState().transactions[2].amount).toBe(110);
  expect(useRecurringStore.getState().scanError).toContain('Try Rescan');
  expect(useRecurringStore.getState().getTotalMonthlyRecurring()).toBeNaN();
  write.mockRestore();
  useRecurringStore.getState().scanTransactions(useTransactionStore.getState().transactions, { force: true });
  expect(useRecurringStore.getState().scanError).toBeNull();
  expect(useRecurringStore.getState().getTotalMonthlyRecurring()).toBe(110);
});

it('keeps purchases, withdrawals and interest paid separate from refunds, transfers and debt payments', () => {
  const ids = groupTransactionsByMerchant(spendingEvents()).flatMap(group => group.transactions.map(row => row.id));
  expect(ids.sort()).toEqual(['atm', 'interest-paid', 'purchase-0', 'purchase-1', 'purchase-2', 'purchase-3', 'purchase-4']);
});

it('latest recurring amount and date agree for every input ordering without changing input', () => {
  const rows = [100, 105, 110].map((amount, month) => makeTransaction({
    id: `monthly-${month}`, merchant: 'Netflix', description: 'Netflix membership', amount,
    date: new Date(2026, 7 + month, 10), transactionSubType: 'purchase',
  }));
  for (const input of [rows, [...rows].reverse(), [rows[1], rows[2], rows[0]]]) {
    const before = input.map(row => row.toJSON());
    const result = detectRecurringPayments(input);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ amount: 110, averageAmount: 105, lastSeen: new Date(2026, 9, 10) });
    expect(input.map(row => row.toJSON())).toEqual(before);
  }
});

it('same-date ties remain deterministic rather than following insertion order', () => {
  const rows = Array.from({ length: 10 }, (_, month) => makeTransaction({ id: `a-${month}`, merchant: 'Netflix', amount: 100, date: new Date(2026, month, 10) }));
  rows.push(rows[9].cloneWith({ id: 'z-latest', amount: 105 }));
  expect(detectRecurringPayments(rows)[0].amount).toBe(105);
  expect(detectRecurringPayments([...rows].reverse())[0].amount).toBe(105);
});

it.each([
  { last: new Date(2026, 0, 31), frequency: 'monthly' as const, expected: new Date(2026, 1, 28) },
  { last: new Date(2024, 0, 31), frequency: 'monthly' as const, expected: new Date(2024, 1, 29) },
  { last: new Date(2026, 2, 31), frequency: 'monthly' as const, expected: new Date(2026, 3, 30) },
  { last: new Date(2024, 1, 29), frequency: 'yearly' as const, expected: new Date(2025, 1, 28) },
  { last: new Date(2024, 10, 30), frequency: 'quarterly' as const, expected: new Date(2025, 1, 28) },
  { last: new Date(2025, 11, 31), frequency: 'monthly' as const, expected: new Date(2026, 0, 31) },
])('calendar prediction stays in the target period: $frequency / $last', ({ last, frequency, expected }) => {
  const before = last.getTime();
  expect(predictNextDate(last, frequency)).toEqual(expected);
  expect(last.getTime()).toBe(before);
});

it('distinct saved services remain separate and excluding one does not exclude the other', () => {
  const rows = ['Google Cloud', 'Google Workspace'].flatMap(merchant => [7, 8, 9].map(month => makeTransaction({
    id: `${merchant}-${month}`, merchant, description: merchant, amount: 100,
    date: new Date(2026, month, 10), transactionSubType: 'purchase',
  })));
  expect(groupTransactionsByMerchant(rows).map(group => group.transactions.length)).toEqual([3, 3]);
  useRecurringStore.getState().scanTransactions(rows);
  expect(useRecurringStore.getState().getTotalMonthlyRecurring()).toBe(200);
  const cloud = useRecurringStore.getState().recurringPayments.find(p => p.merchantName === 'Google Cloud');
  if (!cloud) throw new Error('Missing Google Cloud commitment');
  useRecurringStore.getState().markAsNotRecurring(cloud.id, 'google cloud');
  useRecurringStore.getState().scanTransactions(rows);
  expect(useRecurringStore.getState().recurringPayments).toMatchObject([
    { merchantName: 'Google Workspace', isActive: true, amount: 100 },
  ]);
  expect(useRecurringStore.getState().getTotalMonthlyRecurring()).toBe(100);
});

it('formatting equivalents match but partial brand names and prefixed merchant names are not guessed', () => {
  expect(merchantsMatch('Payment to Netflix Subscription', 'NETFLIX SUBSCRIPTION')).toBe(true);
  expect(merchantsMatch('Payment to Netflix Subscription', 'NETFLIX')).toBe(false);
  expect(merchantsMatch('Amazon Prime', 'Amazon')).toBe(false);
  expect(merchantsMatch('Google Cloud', 'Google Workspace')).toBe(false);
  expect(normalizeMerchantName('Subway')).toBe('subway');
  expect(normalizeMerchantName('Purchaseville')).toBe('purchaseville');
  expect(merchantsMatch('', '')).toBe(false);
});
