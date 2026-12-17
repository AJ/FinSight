import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { makeCategory, makeTransaction } from '@tests/unit/factories';
import { SourceType } from '@/types';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { useOnboardingStore } from '@/lib/store/onboardingStore';
import { computeMonthlyFinancials } from '@/components/dashboard/financialHealth';
import { aggregateByPeriod, buildMonthlyPeriods, buildTrendData } from '@/components/dashboard/trendLineChartData';

// Only the canvas boundary is substituted here. Real chart behavior is checked
// in Playwright; these tests check the data supplied by real application children.
vi.mock('react-chartjs-2', () => ({ Pie: () => <canvas aria-label="Category canvas" />,
  Line: ({ data }: { data: { datasets: { label: string }[] } }) =>
    <div data-testid="bank-trend">{data.datasets.map(dataset => <span key={dataset.label}>{dataset.label}</span>)}</div> }));
import ActualDashboardPage from '@/app/page';
import { AppTestContext } from '../AppTestContext';
function DashboardPage() { return <AppTestContext><ActualDashboardPage /></AppTestContext>; }

const row = (amount: number, type: 'debit' | 'credit', transactionSubType: string, category: string, sourceType = SourceType.Bank) =>
  makeTransaction({ amount, type, transactionSubType, category: makeCategory(category), sourceType, date: '2025-06-15' });
beforeEach(() => {
  useSettingsStore.setState({ currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' } });
  useOnboardingStore.setState({ hasCompletedOnboarding: false });
});
afterEach(() => { cleanup(); useTransactionStore.setState({ transactions: [] }); });
const amountIn = (label: string, amount: string) => expect(within(screen.getByText(label, { exact: true }).parentElement!.parentElement!).getByText(amount)).toBeTruthy();

it('explains income inside the existing Inflow tooltip without changing inflow or adding an income metric', async () => {
  useTransactionStore.setState({ transactions: [row(1000, 'credit', 'income', 'income'), row(500, 'credit', 'debt', 'loans')] });
  render(<DashboardPage />);
  amountIn('Inflow', '₹1,500');
  expect(screen.queryByText('Income', { exact: true })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'About Inflow' }));
  const tooltip = await screen.findByRole('tooltip');
  expect(tooltip.textContent).toContain('Income includes bank transactions classified as earnings, interest received or dividends.');
  expect(tooltip.textContent).toContain('whole investment or lending repayments are not income.');
  expect(tooltip.textContent).toContain('Gains or interest bundled into those repayments are not calculated separately.');
  expect(tooltip.className).toContain('whitespace-pre-line');
});

it('renders full bank outflow and its included components, without double-subtracting them from NCF', async () => {
  useTransactionStore.setState({ transactions: [row(10000, 'credit', 'income', 'income'),
    row(100, 'credit', 'refund', 'groceries'), row(30, 'credit', 'rewards', 'cashback'),
    row(1400, 'debit', 'purchase', 'groceries'), row(100, 'debit', 'withdrawal', 'cash_withdrawal'),
    row(30, 'debit', 'interest', 'interest'), row(2000, 'debit', 'investment', 'investment'),
    row(1200, 'debit', 'debt', 'cc_bill_payment'), row(9999, 'debit', 'purchase', 'shopping', SourceType.CreditCard)] });
  render(<DashboardPage />);
  amountIn('Inflow', '₹10,130'); amountIn('Outflow', '₹4,730'); amountIn('Net Cash Flow', '₹5,400');
  amountIn('Investments', '₹2,000'); amountIn('Debt Payments', '₹1,200');
  expect(screen.getAllByText('Included in Outflow')).toHaveLength(2);
  expect(screen.getByText('53.3% net cash rate')).toBeTruthy();
  expect(within(screen.getByTestId('bank-trend')).getByText('Bank inflow')).toBeTruthy();
  expect(within(screen.getByTestId('bank-trend')).getByText('Bank outflow')).toBeTruthy();
  fireEvent.focus(screen.getByRole('button', { name: 'About Net Cash Flow' }));
  expect((await screen.findByRole('tooltip')).textContent).toContain('Inflow − Outflow');
});

it.each(['outflow-only', 'invalid-dates'])('shows unavailable net cash rate for %s without fabricating 0%%', kind => {
  const transaction = row(100, 'debit', 'purchase', 'shopping');
  if (kind === 'invalid-dates') {
    const serialized = transaction.toJSON();
    // Inject malformed in-memory legacy data without asking the normal ingest path to accept it.
    transaction.toJSON = () => ({ ...serialized, date: 'invalid' });
    Object.defineProperty(transaction, 'date', { value: new Date(NaN) });
  }
  useTransactionStore.setState({ transactions: [transaction] });
  render(<DashboardPage />);
  expect(screen.getByText('Net cash rate unavailable')).toBeTruthy();
  expect(screen.queryByText('0.0% net cash rate')).toBeNull();
  amountIn('Net Cash Flow', kind === 'outflow-only' ? '-₹100' : '₹0');
});

it('shows one compact bank import action instead of bank totals, trend and health with card-only transactions', () => {
  useTransactionStore.setState({ transactions: [row(100, 'debit', 'purchase', 'shopping', SourceType.CreditCard)] });
  render(<DashboardPage />);
  expect(screen.getByText('Import a bank statement to see bank cash flow.')).toBeTruthy();
  for (const label of ['Net Cash Flow', 'Inflow', 'Outflow', 'Investments', 'Debt Payments']) {
    expect(screen.queryByText(label, { exact: true })).toBeNull();
  }
  expect(screen.queryByTestId('bank-trend')).toBeNull();
  expect(screen.queryByText('Financial Health', { exact: true })).toBeNull();
  expect(screen.getByText('Spending by Category', { exact: true })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Import bank statement' }));
  expect(screen.getByLabelText('Upload requested').textContent).toBe('true');
});

it('keeps actual zero contributions visible when imported bank rows are own-account transfers', () => {
  useTransactionStore.setState({ transactions: [row(500, 'debit', 'self_transfer', 'transfer')] });
  render(<DashboardPage />);
  for (const label of ['Net Cash Flow', 'Inflow', 'Outflow', 'Investments', 'Debt Payments']) amountIn(label, '₹0');
  expect(screen.queryByRole('button', { name: 'Import bank statement' })).toBeNull();
  expect(screen.getByTestId('bank-trend')).toBeTruthy();
  expect(screen.getByText('Saved ₹0', { exact: true })).toBeTruthy();
});

it('updates bank presentation when bank rows are added or removed without reloading', () => {
  const card = row(9000, 'debit', 'purchase', 'shopping', SourceType.CreditCard);
  useTransactionStore.setState({ transactions: [card] });
  render(<DashboardPage />);
  expect(screen.queryByTestId('bank-trend')).toBeNull();
  act(() => useTransactionStore.setState({ transactions: [card, row(1000, 'credit', 'income', 'income'), row(250, 'debit', 'purchase', 'groceries')] }));
  amountIn('Inflow', '₹1,000'); amountIn('Outflow', '₹250'); amountIn('Net Cash Flow', '₹750');
  expect(screen.getByTestId('bank-trend')).toBeTruthy();
  expect(screen.getByText('Saved ₹750', { exact: true })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Import bank statement' })).toBeNull();
  act(() => useTransactionStore.setState({ transactions: [card] }));
  expect(screen.getByRole('button', { name: 'Import bank statement' })).toBeTruthy();
  expect(screen.queryByTestId('bank-trend')).toBeNull();
  expect(screen.queryByText('Financial Health', { exact: true })).toBeNull();
  expect(screen.getByText('Spending by Category', { exact: true })).toBeTruthy();
});

it('keeps the existing welcome screen for a genuinely empty transaction collection', () => {
  useTransactionStore.setState({ transactions: [] });
  render(<DashboardPage />);
  expect(screen.getByText('Welcome to FinSight')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Import bank statement' })).toBeNull();
});

it('monthly bank trend includes the final millisecond and ignores card/invalid-date rows when choosing its span', () => {
  const transaction = row(100, 'credit', 'income', 'income');
  Object.defineProperty(transaction, 'date', { value: new Date(2025, 5, 30, 23, 59, 59, 999) });
  const periods = buildMonthlyPeriods(new Date(2025, 5, 1), new Date(2025, 5, 30));
  expect(periods[0].end.getMilliseconds()).toBe(999);
  expect(aggregateByPeriod([transaction], periods).incomeByPeriod).toEqual([100]);
  const invalid = row(900, 'credit', 'income', 'income');
  Object.defineProperty(invalid, 'date', { value: new Date(NaN) });
  const card = row(900, 'debit', 'purchase', 'groceries', SourceType.CreditCard);
  Object.defineProperty(card, 'date', { value: new Date(2024, 0, 1) });
  expect(buildTrendData([invalid, card, transaction]).incomeByPeriod).toEqual([100]);
});

it('health income excludes borrowing/refunds/cashback, while its existing bank-NCF rate and score weights are preserved', () => {
  const result = computeMonthlyFinancials([row(1000, 'credit', 'income', 'income'),
    row(500, 'credit', 'debt', 'loans'), row(100, 'credit', 'refund', 'groceries'),
    row(20, 'credit', 'rewards', 'cashback'), row(200, 'debit', 'purchase', 'groceries'),
    row(300, 'debit', 'investment', 'investment'), row(400, 'debit', 'debt', 'loans')], undefined, false);
  if (!result.hasData) throw new Error('Expected financial data');
  expect(result.totalIncome).toBe(1000);
  expect(result.totalExpenses).toBe(900);
  expect(result.totalSavings).toBe(720);
  expect(result.savingsRate).toBeCloseTo(720 / 1620 * 100);
});

it('shows a legitimate zero net cash rate when positive bank inflow equals full outflow', () => {
  useTransactionStore.setState({ transactions: [row(100, 'credit', 'income', 'income'), row(100, 'debit', 'purchase', 'groceries')] });
  render(<DashboardPage />);
  expect(screen.getByText('0.0% net cash rate')).toBeTruthy();
  expect(screen.queryByText('Net cash rate unavailable')).toBeNull();
});

it('the income-labelled buffer factor uses earnings rather than borrowing as its income input', () => {
  const result = computeMonthlyFinancials([row(1000, 'credit', 'income', 'income'), row(9000, 'credit', 'debt', 'loans')], undefined, false, 500);
  if (!result.hasData) throw new Error('Expected bank data');
  expect(result.totalIncome).toBe(1000);
  expect(result.metrics.find(metric => metric.label === 'Net Position')?.status).toBe('Strong');
  expect(result.score).toBe(100);
});
