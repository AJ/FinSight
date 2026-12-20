import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { SourceType, type Currency } from '@/types';
import { makeCategory, makeTransaction } from '@tests/unit/factories';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { DimensionalAnalysisView } from '@/components/creditCard/DimensionalAnalysisView';
import { CardComparisonTable } from '@/components/creditCard/CardComparisonTable';
import { CardSpendingBreakdown } from '@/components/creditCard/CardSpendingBreakdown';
import { SpendingTab } from '@/components/creditCard/SpendingTab';
import { computePeriodComparison } from '@/components/creditCard/periodComparison';
import { filterCCSpendTransactions } from '@/components/creditCard/spendingAggregation';

import { installChartCanvas } from './chartCanvas';
const bar = installChartCanvas();
const INR: Currency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const USD: Currency = { code: 'USD', symbol: '$', name: 'US Dollar' };
const row = (amount: number, currency = INR, category = 'groceries', subtype = 'purchase', date = '2025-11-15') =>
  makeTransaction({ amount, currency, localCurrency: currency.code, category: makeCategory(category), transactionSubType: subtype,
    type: ['refund', 'rewards', 'debt'].includes(subtype) ? 'credit' : 'debit', sourceType: SourceType.CreditCard, date })
    .cloneWith({ cardIssuer: 'Example', cardLastFour: '1234' });

beforeEach(() => {
  useSettingsStore.setState({ currency: INR });
  useCreditCardStore.setState({ statements: [] });
  useTransactionStore.setState({ transactions: [], bankSummaries: [] });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('17A spending currencies', () => {
  it('uses recorded currency in grouping text, axes and tooltips', () => {
    render(<DimensionalAnalysisView transactions={[row(100, USD)]} periodLabel="Nov 2025" />);
    expect(screen.getByLabelText('Analysis reconciliation').textContent).toContain('$100');
    const props = bar.mock.lastCall![0];
    expect(props.options.scales.x.ticks.callback(100)).toBe('$100');
    fireEvent.click(screen.getByRole('button', { name: 'Table' }));
    expect(screen.getByRole('rowheader', { name: 'Groceries' }).parentElement!.textContent).toContain('$100');
  });

  it('retains usable groups in Table but never charts incompatible amounts as a common scale', () => {
    render(<DimensionalAnalysisView transactions={[row(100), row(200, USD, 'dining')]} periodLabel="Nov 2025" />);
    expect(bar).not.toHaveBeenCalled();
    expect(screen.getAllByRole('status').some(item => item.textContent?.includes('INR, USD'))).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Table' }));
    expect(screen.getByRole('rowheader', { name: 'Groceries' }).parentElement!.textContent).toContain('₹100');
    expect(screen.getByRole('rowheader', { name: 'Dining' }).parentElement!.textContent).toContain('$200');
    expect(screen.getByText('Amounts are sorted within each billed currency.')).toBeTruthy();
    expect(screen.queryByText('₹300')).toBeNull();
  });

  it('does not let an incompatible cashback hide a usable category chart or turn it into a net total', () => {
    render(<DimensionalAnalysisView transactions={[row(100), row(10, USD, 'cashback', 'rewards')]} periodLabel="Nov 2025" />);
    expect(bar).toHaveBeenCalled();
    const totals = screen.getByLabelText('Analysis reconciliation');
    expect(totals.textContent).toContain('Grouped spending after refunds₹100');
    expect(totals.textContent).toContain('$10');
    expect(totals.textContent).toContain('Net card spendingNot available');
    expect(totals.textContent).not.toContain('₹90');
  });

  it('the monthly trend is blocked when its contributing period cannot share one currency', () => {
    const transactions = [row(100), row(200, USD)];
    render(<SpendingTab transactions={transactions} comparison={computePeriodComparison(transactions, 1, new Date(2025, 10, 15), INR)} months={1} />);
    const trend = screen.getByText('Monthly Spending Trend').closest('[data-slot="card"]')!;
    expect(trend.textContent).toContain('INR, USD');
    expect(trend.querySelector('.recharts-surface')).toBeNull();
  });

  it('per-card details keep valid categories and cashback readable even when net spending is blocked', () => {
    const transactions = [row(100), row(10, USD, 'cashback', 'rewards')];
    const period = { start: new Date(2025, 10, 1), end: new Date(2025, 10, 30, 23, 59, 59, 999) };
    render(<CardSpendingBreakdown transactions={filterCCSpendTransactions(transactions)} activityTransactions={transactions} period={period} periodLabel="Nov 2025" />);
    fireEvent.click(screen.getByRole('button', { name: 'View details for Example ****1234' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByLabelText('Spending breakdown').textContent).toContain('Groceries₹100');
    expect(within(dialog).getByLabelText('Spending breakdown').textContent).toContain('$10');
    expect(within(dialog).getByText('Net spending').parentElement!.textContent).toContain('Not available');
  });

  it('card comparison resolves each card independently and reacts to a currency edit', () => {
    const transaction = row(100, USD);
    useTransactionStore.setState({ transactions: [transaction, row(200).cloneWith({ cardLastFour: '2222' })] });
    render(<CardComparisonTable />);
    const first = screen.getByText('Example ****1234').closest('tr')!;
    expect(first.textContent).toContain('$100');
    expect(first.textContent).not.toContain('₹100');
    act(() => useTransactionStore.setState({ transactions: [transaction.cloneWith({ localCurrency: INR })] }));
    expect(screen.getByText('Example ****1234').closest('tr')!.textContent).toContain('₹100');
  });
});
