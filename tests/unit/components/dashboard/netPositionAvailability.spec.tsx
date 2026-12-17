import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { useOnboardingStore } from '@/lib/store/onboardingStore';
import { makeTransaction } from '@tests/unit/factories';
import type { BankStatementSummary } from '@/models/BankStatementSummary';
import type { CreditCardStatement } from '@/types/creditCard';
import { SourceType } from '@/types';

vi.mock('react-chartjs-2', () => ({ Pie: () => <canvas />, Line: () => <canvas /> }));
import ActualDashboardPage from '@/app/page';
import { AppTestContext } from '../AppTestContext';
function DashboardPage() { return <AppTestContext><ActualDashboardPage /></AppTestContext>; }

const bank: BankStatementSummary = {
  id: 'bank', bankName: 'Test Bank', accountNumber: '1234', statementDate: '2025-12-02',
  closingBalanceDate: '2025-11-30', openingBalance: 900, closingBalance: 1000,
  statementPeriodStart: '2025-11-01', statementPeriodEnd: '2025-11-30',
};
const card: CreditCardStatement = {
  id: 'card', fileName: 'card.pdf', parseDate: new Date('2025-12-02'),
  cardIssuer: 'Test Card', cardLastFour: '5678', statementDate: new Date('2025-12-02'),
  statementPeriod: { start: new Date('2025-11-02'), end: new Date('2025-12-01') },
  paymentDueDate: new Date('2025-12-22'), totalDue: 200, minimumDue: 10, creditLimit: 10000,
  availableCredit: 9800, previousBalance: 0, paymentsReceived: 0, purchasesAndCharges: 200,
  isPaid: false,
};
const transaction = (sourceType = SourceType.Bank) => makeTransaction({ sourceType,
  transactionSubType: 'purchase', amount: 20, date: '2025-11-15' });
const position = () => screen.getByLabelText('Estimated net position amount');

beforeEach(() => {
  useTransactionStore.setState({ transactions: [], bankSummaries: [], selectedIds: [] });
  useCreditCardStore.setState({ statements: [] });
  useSettingsStore.setState({ currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' } });
  useOnboardingStore.setState({ hasCompletedOnboarding: false });
});
afterEach(() => {
  cleanup();
  useTransactionStore.setState({ transactions: [], bankSummaries: [], selectedIds: [] });
  useCreditCardStore.setState({ statements: [] });
});

it('shows the recorded bank-only estimate without requiring a card statement', () => {
  useTransactionStore.setState({ transactions: [transaction()], bankSummaries: [bank] });
  render(<DashboardPage />);
  const heading = screen.getByRole('heading', { name: 'Balances & Credit' });
  expect(heading.querySelector('.lucide-wallet')).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Credit Cards' })).toBeNull();
  expect(position().textContent).toBe('₹1,000');
  expect(screen.getByText('No card data')).toBeTruthy();
  expect(screen.queryByText('Recorded Credit Utilization')).toBeNull();
  expect(screen.queryByText('Next Payment Due')).toBeNull();
  expect(screen.getByText('Upload a credit card statement to see utilization and due dates.')).toBeTruthy();
});

it('keeps card-only missing-bank guidance without creating a numeric Net Position', () => {
  useTransactionStore.setState({ transactions: [transaction(SourceType.CreditCard)] });
  useCreditCardStore.setState({ statements: [card] });
  render(<DashboardPage />);
  expect(screen.getByRole('heading', { name: 'Balances & Credit' })).toBeTruthy();
  expect(screen.queryByLabelText('Estimated net position amount')).toBeNull();
  expect(screen.getByText('No bank statement — net cash position cannot be calculated.')).toBeTruthy();
  expect(screen.getByText('Recorded Credit Utilization')).toBeTruthy();
  expect(screen.getByText('Payment Due Dates')).toBeTruthy();
});

it('retains bank minus recorded card debt, updating on new statements and mark-paid without reload', () => {
  useTransactionStore.setState({ transactions: [transaction()], bankSummaries: [bank] });
  render(<DashboardPage />);
  expect(position().textContent).toBe('₹1,000');
  // Summary-only update verifies the parent subscribes to statements, not just transaction changes.
  act(() => useCreditCardStore.setState({ statements: [card] }));
  expect(position().textContent).toBe('₹800');
  expect(screen.getByText('Recorded Credit Utilization')).toBeTruthy();
  expect(screen.getByText('Payment Due Dates')).toBeTruthy();
  expect(screen.queryByText('Upload a credit card statement to see utilization and due dates.')).toBeNull();
  act(() => useCreditCardStore.getState().markStatementPaid(card.id, new Date('2025-12-22'), 200));
  expect(position().textContent).toBe('₹1,000');
});

it('updates on a newly saved bank summary even when transactions have not changed', () => {
  useTransactionStore.setState({ transactions: [transaction()] });
  render(<DashboardPage />);
  expect(screen.queryByText('Estimated Net Position')).toBeNull();
  act(() => useTransactionStore.setState({ bankSummaries: [bank] }));
  expect(position().textContent).toBe('₹1,000');
  act(() => useTransactionStore.setState({ bankSummaries: [{ ...bank, closingBalance: 0 }] }));
  expect(position().textContent).toBe('₹0');
});

it('does not turn an unknown bank closing balance into zero', () => {
  useTransactionStore.setState({ transactions: [transaction()], bankSummaries: [{ ...bank, closingBalance: null }] });
  render(<DashboardPage />);
  expect(screen.getByText('Estimated Net Position')).toBeTruthy();
  expect(screen.queryByLabelText('Estimated net position amount')).toBeNull();
});

it('preserves the existing welcome screen with neither bank nor card data', () => {
  render(<DashboardPage />);
  expect(screen.getByText('Welcome to FinSight')).toBeTruthy();
  expect(screen.queryByText('Estimated Net Position')).toBeNull();
});
