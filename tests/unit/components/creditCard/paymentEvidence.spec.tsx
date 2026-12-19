import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { StatementHistoryCard } from '@/components/creditCard/StatementHistoryCard';
import { FinancialHealthScoreCard } from '@/components/creditCard/FinancialHealthScoreCard';
import { FinancialHealthCard } from '@/components/dashboard/FinancialHealthCard';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { paymentStatement } from '../../creditCard/paymentFixture';
import { makeTransaction } from '../../factories';
import { SourceType } from '@/models/SourceType';

const originalCards = useCreditCardStore.getState();
const originalTransactions = useTransactionStore.getState();
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 9, 17, 12));
  useCreditCardStore.setState({ ...originalCards, statements: [] });
  useTransactionStore.setState({ ...originalTransactions, transactions: [], bankSummaries: [] });
});
afterEach(() => {
  cleanup();
  useCreditCardStore.setState(originalCards, true);
  useTransactionStore.setState(originalTransactions, true);
  vi.useRealTimers();
});

describe('what saved statements establish about payments', () => {
  it.each([
    { previousBalance: 1000, paymentsReceived: 500, totalDue: 100, lateFee: 0 },
    { previousBalance: 1000, paymentsReceived: 1000, totalDue: 5000, lateFee: 50 },
    { previousBalance: 1000, paymentsReceived: 950, totalDue: 1000, lateFee: null },
    { previousBalance: 1000, paymentsReceived: 1000, totalDue: 1000, paymentDueDate: null },
    { previousBalance: 0, paymentsReceived: 0, totalDue: 0 },
    { previousBalance: null, paymentsReceived: null, totalDue: null },
    { paymentsReceived: 10, minimumDue: 10, interestCharged: 5 },
    { paymentsReceived: 2000, totalDue: 100, paidAmount: 100, paidDate: new Date(2026, 9, 5) },
  ])('does not infer repayment or debt risk from %j', fields => {
    useCreditCardStore.getState().addStatement(paymentStatement(fields));
    useTransactionStore.setState({ transactions: [makeTransaction({ id: 'purchase', type: 'debit',
      transactionSubType: 'purchase', sourceType: SourceType.CreditCard, date: '2026-10-01', amount: 100 })] });
    const { container } = render(<><FinancialHealthCard /><FinancialHealthScoreCard compact /><StatementHistoryCard /></>);
    expect(screen.getByText('Score not available')).toBeTruthy();
    expect(screen.getByText('Payment history cannot be established.')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Example.*1234/ }).textContent).toContain('0/1 Paid');
    expect(container.textContent).not.toMatch(/Healthy Payment Behavior|HIGH RISK|Total Revolving Debt|Months Revolving|Min Only/);
    expect(screen.queryByText('Payments')).toBeNull();
  });

  it.each([false, true])('keeps separate card histories through changes and reload, reversed=%s', async reverse => {
    const rows = [
      paymentStatement({ id: 'target', cardIssuer: 'North-West Bank', cardLastFour: '0001' }),
      paymentStatement({ id: 'issuer', cardIssuer: 'North Bank', cardLastFour: '0001' }),
      paymentStatement({ id: 'suffix', cardIssuer: 'North-West Bank', cardLastFour: '1234' }),
    ];
    useCreditCardStore.getState().addStatements(reverse ? rows.reverse() : rows);
    render(<StatementHistoryCard />);
    const group = (issuer: string, digits: string) =>
      screen.getByRole('button', { name: new RegExp('^' + issuer + ' .*' + digits) });
    fireEvent.click(group('North-West Bank', '0001'));
    fireEvent.click(screen.getByRole('button', { name: 'Mark as Paid for North-West Bank ****0001, Statement date: 02 Oct 2026' }));
    await act(async () => { await useCreditCardStore.persist.rehydrate(); });
    expect(group('North-West Bank', '0001').textContent).toContain('1/1 Paid');
    expect(group('North Bank', '0001').textContent).toContain('0/1 Paid');
    expect(group('North-West Bank', '1234').textContent).toContain('0/1 Paid');
    fireEvent.click(screen.getByRole('button', { name: 'Mark as Unpaid for North-West Bank ****0001, Statement date: 02 Oct 2026' }));
    await act(async () => { await useCreditCardStore.persist.rehydrate(); });
    expect(group('North-West Bank', '0001').textContent).toContain('0/1 Paid');
    const target = useCreditCardStore.getState().statements.find(row => row.id === 'target');
    expect(target?.isPaid).toBe(false);
    expect(target?.paidAmount).toBeUndefined();
    expect(target?.paidDate).toBeUndefined();
  });

  it('restores the bank-only score when the last statement is removed', () => {
    useTransactionStore.setState({ transactions: [makeTransaction({ id: 'income', type: 'credit',
      transactionSubType: 'income', sourceType: SourceType.Bank, date: '2026-10-01', amount: 1000 })] });
    render(<FinancialHealthCard />);
    expect(screen.getByText('/100')).toBeTruthy();
    act(() => useCreditCardStore.getState().addStatement(paymentStatement({ paymentsReceived: 100 })));
    expect(screen.getByText('Score not available')).toBeTruthy();
    expect(screen.queryByText('/100')).toBeNull();
    act(() => useCreditCardStore.getState().clearStatements());
    expect(screen.getByText('/100')).toBeTruthy();
    expect(screen.queryByText('Score not available')).toBeNull();
  });

  it.each([false, true])('neither page rewards unknown payments, even if marked Paid=%s', isPaid => {
    useCreditCardStore.getState().addStatement(paymentStatement({ isPaid }));
    useTransactionStore.setState({ transactions: [makeTransaction({ id: 'purchase', type: 'debit',
      transactionSubType: 'purchase', sourceType: SourceType.CreditCard, date: '2026-10-01', amount: 100 })] });
    render(<><section data-testid="dashboard"><FinancialHealthCard /></section>
      <section data-testid="card-health"><FinancialHealthScoreCard /></section>
      <section data-testid="compact-health"><FinancialHealthScoreCard compact /></section></>);
    for (const id of ['dashboard', 'card-health']) {
      const section = screen.getByTestId(id);
      expect(within(section).getByText('Score not available')).toBeTruthy();
      expect(within(section).getByText('Utilization')).toBeTruthy();
      // A supported utilization rating remains valid; it is not payment praise.
      expect(section.querySelector('svg circle')).toBeNull();
      expect(within(section).queryByText('Payments')).toBeNull();
    }
    expect(within(screen.getByTestId('compact-health')).getByText('Not available')).toBeTruthy();
  });
});
