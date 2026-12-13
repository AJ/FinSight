import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { RecurringPaymentsSummary } from '@/components/recurring/RecurringPaymentsSummary';
import { recurringSummaryMoney } from '@/components/recurring/recurringSummaryMoney';
import { useRecurringStore } from '@/lib/store/recurringStore';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { makeTransaction, makeCategory } from '@tests/unit/factories';
import { SourceType, type Currency } from '@/types';
import type { RecurringPayment } from '@/lib/recurring';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
const INR: Currency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const USD: Currency = { code: 'USD', symbol: '$', name: 'US Dollar' };
const transaction = (currency = INR) => makeTransaction({ amount: 100, currency, localCurrency: currency.code,
  transactionSubType: 'purchase', category: makeCategory('utilities'), sourceType: SourceType.CreditCard });
const payment = (id: string, ids: string[], amount = 100): RecurringPayment => ({ id, transactionIds: ids, amount,
  averageAmount: amount, merchantName: id, originalMerchantNames: [id], category: 'utilities', frequency: 'monthly',
  confidence: 1, firstSeen: new Date('2025-01-01'), lastSeen: new Date('2025-02-01'), occurrenceCount: ids.length,
  isActive: true, status: 'active' });
beforeEach(() => {
  useSettingsStore.setState({ currency: INR });
  useRecurringStore.setState({ recurringPayments: [], lastScanned: new Date(), isScanning: false });
  useTransactionStore.setState({ transactions: [] });
});
afterEach(cleanup);

describe('dashboard recurring display units', () => {
  it('uses linked billed units without editing records or rerunning detection', () => {
    const row = transaction(USD), saved = payment('usd', [row.id]);
    useTransactionStore.setState({ transactions: [row] });
    useRecurringStore.setState({ recurringPayments: [saved] });
    render(<RecurringPaymentsSummary />);
    expect(screen.getByText('$100')).toBeTruthy();
    expect(useRecurringStore.getState().recurringPayments[0]).toEqual(saved);
  });
  it('rejects incompatible active amounts and responds to store edits without reload', () => {
    const a = transaction(), b = transaction(USD);
    useTransactionStore.setState({ transactions: [a, b] });
    useRecurringStore.setState({ recurringPayments: [payment('inr', [a.id]), payment('usd', [b.id])] });
    render(<RecurringPaymentsSummary />);
    expect(screen.getByText('Not available')).toBeTruthy();
    expect(screen.queryByText('₹200')).toBeNull();
    act(() => useRecurringStore.setState({ recurringPayments: [payment('inr', [a.id])] }));
    expect(screen.getByText('₹100')).toBeTruthy();
  });
  it('ignores inactive payments and preserves currency-less saved-summary fallback', () => {
    const foreign = transaction(USD);
    const inactive = { ...payment('inactive', [foreign.id]), isActive: false };
    const result = recurringSummaryMoney([payment('legacy', []), inactive], [foreign], INR);
    expect(result.total).toMatchObject({ status: 'ready', currency: { code: 'INR' } });
    expect(result.byPayment.get(inactive)).toMatchObject({ status: 'ready', currency: { code: 'USD' } });
    expect(recurringSummaryMoney([payment('invalid', [], NaN)], [], INR).total.status).toBe('blocked');
  });
  it('blocks a recurring group whose linked history has incompatible billed units', () => {
    const a = transaction(), b = transaction(USD);
    const mixed = payment('mixed', [a.id, b.id]);
    const c = transaction(USD);
    const valid = payment('another', [c.id]);
    const result = recurringSummaryMoney([mixed, valid], [a, b, c], INR);
    expect(result.total.status).toBe('blocked');
    expect(result.byPayment.get(mixed)?.status).toBe('blocked');
    expect(result.byPayment.get(valid)).toMatchObject({ status: 'ready', currency: { code: 'USD' } });
  });
});
