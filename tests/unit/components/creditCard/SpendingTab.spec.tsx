import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { SpendingTab } from '@/components/creditCard/SpendingTab';
import { CardSpendingBreakdown } from '@/components/creditCard/CardSpendingBreakdown';
import { SpendingPeriodControls, useSpendingPeriod } from '@/components/creditCard/SpendingPeriodControls';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { SourceType } from '@/types';
import { makeCategory, makeTransaction } from '@tests/unit/factories';
import { formatCurrency } from '@/lib/currencyFormatter';

import { installChartCanvas } from './chartCanvas';
installChartCanvas();

const currency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const row = (amount: number, subtype = 'purchase', category = 'groceries') =>
  makeTransaction({ amount, date: '2025-11-10', transactionSubType: subtype, category: makeCategory(category),
    type: subtype === 'purchase' ? 'debit' : 'credit', sourceType: SourceType.CreditCard })
    .cloneWith({ cardIssuer: 'Issuer', cardLastFour: '1234' });

beforeEach(() => {
  useTransactionStore.setState({ transactions: [], bankSummaries: [] });
  useCreditCardStore.setState({ statements: [] });
  useSettingsStore.setState({ currency });
});
afterEach(cleanup);

const byCard = () => screen.getByText('By Card', { exact: true }).closest('[data-slot="card"]') as HTMLElement;

function SelectedSpending() {
  const transactions = useTransactionStore(state => state.transactions);
  const period = useSpendingPeriod(transactions);
  return <><SpendingPeriodControls period={period} /><CardSpendingBreakdown transactions={period.transactions} activityTransactions={period.activityTransactions} period={period.comparison?.currentPeriod ?? null} periodLabel={period.periodLabel} /><SpendingTab transactions={period.transactions} comparison={period.comparison} months={Number(period.periodMonths)} /></>;
}

describe('SpendingTab summary layout', () => {
  it('does not plot an empty period as zero spending when the only entry is a bill payment', () => {
    useTransactionStore.setState({ transactions: [row(2200, 'debt', 'cc_bill_payment')] });
    render(<SelectedSpending />);
    expect(screen.getByText('No spending recorded in this period.')).toBeTruthy();
    expect(document.querySelector('.recharts-surface')).toBeNull();
  });

  it('bounds the standalone card breakdown without a fixed empty height or nested scrolling', () => {
    useTransactionStore.setState({ transactions: [
      ...Array.from({ length: 18 }, (_, index) => row(100 + index).cloneWith({
        cardLastFour: String(index).padStart(4, '0'),
      })),
      row(10, 'rewards', 'cashback').cloneWith({ cardLastFour: '0000' }),
    ] });
    render(<SelectedSpending />);
    const widget = byCard();
    const list = within(widget).getByRole('region', { name: 'Spending by card' });
    expect(list.tabIndex).toBe(0);
    expect(list.classList.contains('max-h-48')).toBe(false);
    expect(list.classList.contains('md:overflow-y-auto')).toBe(true);
    expect(list.classList.contains('md:flex-1')).toBe(true);
    expect(list.classList.contains('min-h-0')).toBe(true);
    expect(within(list).getAllByText(/^Issuer \*\*\*\*/)).toHaveLength(18);
    expect(within(list).getByText('Issuer ****0017')).toBeTruthy();
    expect(within(list).getByText('Issuer ****0000')).toBeTruthy();
    expect(list.contains(within(widget).getByText('Net card spending'))).toBe(true);
    expect(within(widget).getAllByText('Cashback credited').every(text => list.contains(text))).toBe(true);
    expect(list.querySelectorAll('.overflow-y-auto')).toHaveLength(0);
    expect(widget.classList.contains('md:max-h-[26rem]')).toBe(true);
    expect(widget.classList.contains('md:h-[26rem]')).toBe(false);
    expect(widget.classList.contains('h-[26rem]')).toBe(false);
    const content = screen.getByRole('region', { name: 'Spending analysis chart' });
    expect(content.tabIndex).toBe(0);
    expect(content.classList.contains('overflow-auto')).toBe(true);
    expect(content.classList.contains('flex-1')).toBe(true);
    expect(content.parentElement?.classList.contains('h-80')).toBe(true);
  });

  it('does not mount a card breakdown inside Spending', () => {
    const transactions = [row(100)];
    useTransactionStore.setState({ transactions });
    function SpendingOnly() {
      const period = useSpendingPeriod(transactions);
      return <SpendingTab transactions={period.transactions} comparison={period.comparison} months={3} />;
    }
    render(<SpendingOnly />);
    expect(screen.queryByText('By Card', { exact: true })).toBeNull();
    expect(screen.getByText('Spending Breakdown', { exact: true })).toBeTruthy();
    expect(screen.queryByText('By Category', { exact: true })).toBeNull();
    expect(screen.queryByText('Top Merchants', { exact: true })).toBeNull();
    expect(screen.getByText('Monthly Spending Trend', { exact: true })).toBeTruthy();
  });

  it('contains the reconciled total and positive cashback inside By Card without double subtraction', async () => {
    useTransactionStore.setState({ transactions: [row(1000), row(200, 'refund'),
      row(50, 'rewards', 'cashback'), row(900, 'debt', 'cc_bill_payment')] });
    render(<SelectedSpending />);
    const card = within(byCard());
    expect(card.getByText('Net card spending')).toBeTruthy();
    expect(card.getAllByText(formatCurrency(750, currency))).toHaveLength(2);
    expect(card.getByText('3 spending transactions · Sep 2025 - Nov 2025')).toBeTruthy();
    expect(card.getAllByText('Cashback credited')).toHaveLength(1);
    expect(card.getAllByText(formatCurrency(50, currency))).toHaveLength(1);
    expect(card.queryByText(formatCurrency(-50, currency))).toBeNull();
    expect(card.queryByText(formatCurrency(900, currency))).toBeNull();
    expect(card.getByText('Included in net spending')).toBeTruthy();
    expect(screen.queryByText(/Net CC Spending:/)).toBeNull();
    fireEvent.focus(card.getByRole('button', { name: 'How cashback affects spending' }));
    expect((await screen.findByRole('tooltip')).textContent).toContain('not allocated to categories or merchants');
  });

  it('keeps negative totals and reacts to transaction edits without navigation', () => {
    useTransactionStore.setState({ transactions: [row(40, 'rewards', 'cashback')] });
    render(<SelectedSpending />);
    expect(within(byCard()).getAllByText(formatCurrency(-40, currency))).toHaveLength(2);
    expect(within(byCard()).getByText('1 spending transaction · Sep 2025 - Nov 2025')).toBeTruthy();
    act(() => useTransactionStore.setState({ transactions: [row(100)] }));
    expect(within(byCard()).getAllByText(formatCurrency(100, currency))).toHaveLength(2);
    expect(within(byCard()).queryByRole('button', { name: 'How cashback affects spending' })).toBeNull();
    act(() => useTransactionStore.setState({ transactions: [] }));
    expect(screen.getByText('No Spending Data')).toBeTruthy();
  });

  it('uses historical card dates rather than the current clock or newer bank activity', () => {
    useTransactionStore.setState({ transactions: [row(100).cloneWith({ date: '2024-12-10' }),
      row(80).cloneWith({ date: '2024-11-10' }),
      row(900).cloneWith({ date: '2026-10-01', sourceType: SourceType.Bank })] });
    render(<SelectedSpending />);
    expect(screen.getByRole('combobox', { name: 'Ending month' }).textContent).toContain('Dec 2024');
    expect(screen.getAllByRole('combobox')).toHaveLength(3);
    expect(screen.getByRole('combobox', { name: 'Period length' }).textContent).toContain('3 months');
    expect(within(byCard()).getAllByText(formatCurrency(180, currency))).toHaveLength(2); // Total and card; categories live in the dialog.
    expect(within(byCard()).queryByText(formatCurrency(900, currency))).toBeNull();
    expect(within(screen.getByText('Current net spending').parentElement!).getByText(formatCurrency(180, currency))).toBeTruthy();
    expect(within(screen.getByText('Previous net spending').parentElement!).getByText('No spending recorded')).toBeTruthy();
    expect(screen.queryByRole('tab')).toBeNull();
  });

  it('keeps card details signed, complete and separate from cashback', () => {
    useTransactionStore.setState({ transactions: [row(1000), row(200, 'refund'), row(50, 'rewards', 'cashback'),
      row(60, 'refund', 'shopping').cloneWith({ cardIssuer: undefined, cardLastFour: undefined })] });
    render(<SelectedSpending />);
    expect(within(byCard()).getByText('Unknown card')).toBeTruthy();
    expect(within(byCard()).getAllByText(formatCurrency(-60, currency))).toHaveLength(1);
    fireEvent.click(within(byCard()).getByRole('button', { name: 'View details for Issuer ****1234' }));
    const details = screen.getByRole('dialog', { name: 'Issuer ****1234' });
    expect(within(details).getByText('3 spending transactions')).toBeTruthy();
    expect(within(details).getAllByText(formatCurrency(800, currency))).toHaveLength(2);
    expect(within(details).getAllByText(formatCurrency(50, currency))).toHaveLength(2);
  });
});
