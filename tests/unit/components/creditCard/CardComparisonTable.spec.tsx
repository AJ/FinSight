import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { CardComparisonTable } from '@/components/creditCard/CardComparisonTable';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useCreditCardStore, createCreditCardStatement } from '@/lib/store/creditCardStore';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { SourceType } from '@/types';
import { makeTransaction, makeCategory } from '@tests/unit/factories';
import { formatCurrency } from '@/lib/currencyFormatter';

const currency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const row = (amount: number, subtype = 'purchase', category = 'groceries') => makeTransaction({
  date: new Date(2025, 10, 10), amount, transactionSubType: subtype, category: makeCategory(category),
  type: subtype === 'purchase' ? 'debit' : 'credit', sourceType: SourceType.CreditCard,
}).cloneWith({ cardIssuer: 'Issuer', cardLastFour: '1234' });

beforeEach(() => {
  useTransactionStore.setState({ transactions: [], bankSummaries: [] });
  useSettingsStore.setState({ currency });
  useCreditCardStore.setState({ statements: [createCreditCardStatement({ cardIssuer: 'Issuer', cardLastFour: '1234',
    fileName: 'comparison-test', parseDate: new Date(2025, 11, 2), isPaid: false,
    availableCredit: 9500, previousBalance: null, paymentsReceived: null, purchasesAndCharges: null,
    statementDate: new Date(2025, 11, 2), statementPeriod: { start: new Date(2025, 10, 2), end: new Date(2025, 11, 1) },
    totalDue: 500, minimumDue: 10, creditLimit: 10000, paymentDueDate: new Date(2025, 11, 22) })] });
});
afterEach(cleanup);

describe('CardComparisonTable', () => {
  it('uses the latest imported calendar month and reconciles refunds/cashback without bill payments', () => {
    useTransactionStore.setState({ transactions: [row(1000), row(200, 'refund'), row(50, 'rewards', 'cashback'), row(900, 'debt', 'cc_bill_payment')] });
    render(<CardComparisonTable />);
    const table = screen.getByRole('table');
    expect(screen.getByRole('combobox', { name: 'Card comparison ending month' }).textContent).toContain('Nov 2025');
    const card = within(table).getByText('Issuer ****1234').closest('tr')!;
    expect(within(card).getByText(formatCurrency(750, currency))).toBeTruthy();
    expect(within(card).getByText('3')).toBeTruthy();
    expect(within(card).getByText(formatCurrency(50, currency))).toBeTruthy();
    expect(within(card).getByText('5%')).toBeTruthy();
    expect(within(card).getByRole('progressbar', { name: 'Credit utilization for Issuer ****1234' })
      .getAttribute('aria-valuenow')).toBe('5');
    expect(card.textContent).toContain('Statement date:');
    expect(within(card).queryByText(formatCurrency(900, currency))).toBeNull();
    expect(within(card).getByText(formatCurrency(800, currency))).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Card comparison results' }).tabIndex).toBe(0);
  });

  it('shows refund-only and unknown-card rows and responds to saved edits and snapshot changes', () => {
    useTransactionStore.setState({ transactions: [row(60, 'refund').cloneWith({ cardIssuer: undefined, cardLastFour: undefined })] });
    render(<CardComparisonTable />);
    const unknown = screen.getByText('Unknown card').closest('tr')!;
    expect(within(unknown).getAllByText(formatCurrency(-60, currency))).toHaveLength(2);
    expect(within(unknown).getByText('Not available')).toBeTruthy();
    expect(screen.getByText('No recorded spending')).toBeTruthy();
    act(() => useTransactionStore.setState({ transactions: [row(20)] }));
    expect(screen.queryByText('Unknown card')).toBeNull();
    expect(screen.getByText('Issuer ****1234').closest('tr')?.textContent).toContain(formatCurrency(20, currency));
    act(() => useCreditCardStore.getState().markStatementPaid(useCreditCardStore.getState().statements[0].id, new Date(2025, 11, 20)));
    expect(screen.getByText('0%')).toBeTruthy();
  });

  it('keeps a genuine cancelled total visible and supports keyboard-operable sorting', () => {
    useTransactionStore.setState({ transactions: [row(100), row(100, 'refund')] });
    render(<CardComparisonTable />);
    const card = screen.getByText('Issuer ****1234').closest('tr')!;
    expect(within(card).getAllByText(formatCurrency(0, currency))).toHaveLength(3);
    expect(within(card).queryByText('No recorded spending')).toBeNull();
    const sort = screen.getByRole('button', { name: 'Net spending' });
    expect(sort.closest('th')?.getAttribute('aria-sort')).toBe('descending');
    fireEvent.click(sort);
    expect(sort.closest('th')?.getAttribute('aria-sort')).toBe('ascending');
  });

  it('does not fabricate a calendar period from statement-only data', () => {
    render(<CardComparisonTable />);
    expect(screen.getByText('No dated card transactions available for comparison.')).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });
});
