import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { CategoryPieChart } from '@/components/dashboard/CategoryPieChart';
import { TrendLineChart } from '@/components/dashboard/TrendLineChart';
import { FinancialHealthCard } from '@/components/dashboard/FinancialHealthCard';
import { FinancialHealthScoreCard } from '@/components/creditCard/FinancialHealthScoreCard';
import type { CreditCardStatement } from '@/types/creditCard';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { useOnboardingStore } from '@/lib/store/onboardingStore';
import { SourceType, type Currency } from '@/types';
import { makeCategory, makeTransaction } from '@tests/unit/factories';

const { pie, line } = vi.hoisted(() => ({ pie: vi.fn(), line: vi.fn() }));
vi.mock('react-chartjs-2', () => ({
  Pie: (props: unknown) => { pie(props); return <canvas aria-label="Captured category chart" />; },
  Line: (props: unknown) => { line(props); return <canvas aria-label="Captured bank chart" />; },
}));
import ActualDashboardPage from '@/app/page';
import { AppTestContext } from '../AppTestContext';
function DashboardPage() { return <AppTestContext><ActualDashboardPage /></AppTestContext>; }

const INR: Currency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const USD: Currency = { code: 'USD', symbol: '$', name: 'US Dollar' };
const EUR: Currency = { code: 'EUR', symbol: '€', name: 'Euro' };
const row = (amount: number, currency = INR, subtype = 'purchase', sourceType = SourceType.CreditCard, category = 'groceries') =>
  makeTransaction({ amount, currency, localCurrency: currency.code, transactionSubType: subtype,
    type: ['income', 'refund', 'rewards'].includes(subtype) ? 'credit' : 'debit',
    category: makeCategory(category), sourceType, date: '2025-11-15' });

beforeEach(() => {
  useSettingsStore.setState({ currency: INR });
  useTransactionStore.setState({ transactions: [], bankSummaries: [] });
  useCreditCardStore.setState({ statements: [] });
  useOnboardingStore.setState({ hasCompletedOnboarding: false });
  pie.mockClear(); line.mockClear();
});
afterEach(cleanup);
const metric = (label: string) => screen.getByText(label, { exact: true }).parentElement!.parentElement!;

describe('17A dashboard monetary presentation', () => {
  it('labels explicit billed USD correctly and keeps that label after base settings change', () => {
    const transaction = row(100, USD);
    const before = transaction.toJSON();
    render(<CategoryPieChart transactions={[transaction]} />);
    expect(screen.getByLabelText('Spending reconciliation').textContent).toContain('$100');
    expect(pie.mock.lastCall![0].options.plugins.tooltip.callbacks.label({ label: 'Groceries (100%)', parsed: 100 })).toBe('Groceries: $100');
    act(() => useSettingsStore.setState({ currency: EUR }));
    expect(screen.getByLabelText('Spending reconciliation').textContent).toContain('$100');
    expect(screen.getByLabelText('Spending reconciliation').textContent).not.toContain('€');
    expect(transaction.toJSON()).toEqual(before);
  });

  it('does not sum currencies into a pie; valid categories remain readable in their own units', () => {
    render(<CategoryPieChart transactions={[row(100), row(200, USD, 'purchase', SourceType.CreditCard, 'dining')]} />);
    expect(pie).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toContain('INR, USD');
    const groups = screen.getByLabelText('Recorded category amounts');
    expect(groups.textContent).toContain('Groceries₹100');
    expect(groups.textContent).toContain('Dining$200');
    expect(screen.queryByText('₹300')).toBeNull();
  });

  it('keeps a usable category pie when only cashback conflicts with its currency', () => {
    render(<CategoryPieChart transactions={[row(100), row(10, USD, 'rewards', SourceType.CreditCard, 'cashback')]} />);
    expect(pie).toHaveBeenCalled();
    const reconciliation = screen.getByLabelText('Spending reconciliation');
    expect(reconciliation.textContent).toContain('Categories shown in chart₹100');
    expect(reconciliation.textContent).toContain('Card cashback deducted$10');
    expect(reconciliation.textContent).toContain('Net spendingNot available');
    expect(reconciliation.textContent).not.toContain('₹90');
  });

  it('retains zero and invalid contributing amounts for checks instead of silently discarding them', () => {
    const invalid = row(10);
    Object.defineProperty(invalid, 'amount', { value: NaN });
    const view = render(<CategoryPieChart transactions={[invalid, row(20, INR, 'purchase', SourceType.CreditCard, 'shopping')]} />);
    expect(pie).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Recorded category amounts').textContent).toContain('Shopping₹20');
    expect(screen.getByLabelText('Recorded category amounts').textContent).toContain('Not available');
    view.rerender(<CategoryPieChart transactions={[row(100), row(0, USD)]} />);
    expect(screen.getAllByRole('status').some(item => item.textContent?.includes('INR, USD'))).toBe(true);
    expect(pie).not.toHaveBeenCalled();
  });

  it('uses base for missing billed currency and ignores original foreign units', () => {
    const missing = row(25);
    Object.defineProperty(missing, 'localCurrency', { value: undefined });
    act(() => useSettingsStore.setState({ currency: USD }));
    const view = render(<CategoryPieChart transactions={[missing]} />);
    expect(screen.getByLabelText('Spending reconciliation').textContent).toContain('$25');
    const original = row(80).cloneWith({ originalCurrency: USD, originalAmount: 1, isInternational: true });
    view.rerender(<CategoryPieChart transactions={[original]} />);
    expect(screen.getByLabelText('Spending reconciliation').textContent).toContain('₹80');
  });

  it('isolates bank metrics from card currencies, own transfers and unrelated invalid amounts', () => {
    const transfer = row(9999, USD, 'self_transfer', SourceType.Bank, 'transfer');
    Object.defineProperty(transfer, 'amount', { value: NaN });
    useTransactionStore.setState({ transactions: [row(1000, INR, 'income', SourceType.Bank, 'income'),
      row(100, INR, 'purchase', SourceType.Bank), row(200, USD), transfer] });
    render(<DashboardPage />);
    expect(within(metric('Net Cash Flow')).getByText('₹900')).toBeTruthy();
    expect(within(metric('Inflow')).getByText('₹1,000')).toBeTruthy();
    expect(within(metric('Outflow')).getByText('₹100')).toBeTruthy();
    expect(within(metric('Investments')).getByText('₹0')).toBeTruthy();
    expect(screen.getByText('90.0% net cash rate')).toBeTruthy();
    expect(line).toHaveBeenCalled();
  });

  it('blocks only incompatible bank measures and never shows a ratio or score from their sum', () => {
    useTransactionStore.setState({ transactions: [row(1000, INR, 'income', SourceType.Bank, 'income'),
      row(100, USD, 'purchase', SourceType.Bank)] });
    render(<DashboardPage />);
    expect(within(metric('Net Cash Flow')).getByText('Not available')).toBeTruthy();
    expect(within(metric('Inflow')).getByText('₹1,000')).toBeTruthy();
    expect(within(metric('Outflow')).getByText('$100')).toBeTruthy();
    expect(screen.getByText('Net cash rate unavailable')).toBeTruthy();
    expect(line).not.toHaveBeenCalled();
    expect(screen.queryByText('Saved ₹900')).toBeNull();
  });

  it('uses actual bank units for flow and health and reacts without a reload', () => {
    const income = row(1000, USD, 'income', SourceType.Bank, 'income');
    useTransactionStore.setState({ transactions: [income, row(100, USD, 'purchase', SourceType.Bank)] });
    render(<DashboardPage />);
    expect(within(metric('Net Cash Flow')).getByText('$900')).toBeTruthy();
    expect(screen.getByText('Saved $900')).toBeTruthy();
    expect(line.mock.lastCall![0].options.scales.y.ticks.callback(100)).toBe('$100');
    act(() => useTransactionStore.setState({ transactions: [income, row(200, USD, 'purchase', SourceType.Bank)] }));
    expect(within(metric('Net Cash Flow')).getByText('$800')).toBeTruthy();
  });

  it('checks only the plotted bank date window rather than older unused currencies', () => {
    render(<TrendLineChart transactions={[row(100, USD, 'income', SourceType.Bank, 'income').cloneWith({ date: '2020-01-01' }),
      row(200, INR, 'income', SourceType.Bank, 'income').cloneWith({ date: '2025-11-15' })]} />);
    expect(line).toHaveBeenCalled();
    expect(line.mock.lastCall![0].options.scales.y.ticks.callback(100)).toBe('₹100');
  });

  it('a blocked health display does not fabricate a zero-based savings result', () => {
    useTransactionStore.setState({ transactions: [row(100, USD, 'purchase', SourceType.Bank), row(100, INR, 'income', SourceType.Bank, 'income')] });
    render(<FinancialHealthCard />);
    expect(screen.getByRole('status').textContent).toContain('Cannot combine');
    expect(screen.queryByText(/Saved|Overspent by|On track to/)).toBeNull();
  });

  it('the card-page score applies the same currency input boundary as the dashboard', () => {
    const statement: CreditCardStatement = { id: 'card', fileName: 'synthetic', parseDate: new Date('2025-11-02'),
      cardIssuer: 'Example', cardLastFour: '1234', statementDate: new Date('2025-11-02'), paymentDueDate: null,
      statementPeriod: { start: null, end: null }, totalDue: 100, minimumDue: 10, creditLimit: 1000,
      availableCredit: null, previousBalance: null, purchasesAndCharges: null, paymentsReceived: null, isPaid: false };
    useCreditCardStore.setState({ statements: [statement] });
    useTransactionStore.setState({ transactions: [row(100, USD, 'purchase', SourceType.Bank), row(100, INR, 'income', SourceType.Bank, 'income')] });
    render(<FinancialHealthScoreCard compact />);
    expect(screen.getByText('Not available')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('Cannot combine');
    expect(screen.queryByText('/100')).toBeNull();
  });
});
