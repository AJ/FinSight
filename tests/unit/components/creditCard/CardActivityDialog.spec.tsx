import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SourceType } from '@/types';
import { makeTransaction, makeCategory } from '@tests/unit/factories';
import { formatCheckedMoney } from '@/lib/analytics/monetaryPresentation';
import { buildCardDetails } from '@/components/creditCard/cardActivityDetails';
import { CardActivityDialog } from '@/components/creditCard/CardActivityDialog';
import { CardSpendingBreakdown } from '@/components/creditCard/CardSpendingBreakdown';
import { SpendingPeriodControls, useSpendingPeriod } from '@/components/creditCard/SpendingPeriodControls';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { formatCurrency } from '@/lib/currencyFormatter';

const currency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const period = { start: new Date(2025, 10, 1), end: new Date(2025, 10, 30, 23, 59, 59, 999) };
const row = (amount: number, type: 'debit' | 'credit' = 'debit', subtype = 'purchase', category = 'groceries') =>
  makeTransaction({ amount, type, date: '2025-11-15', transactionSubType: subtype, category: makeCategory(category),
    sourceType: SourceType.CreditCard }).cloneWith({ cardIssuer: 'Issuer', cardLastFour: '1234' });
const fixture = () => [
  ...Array.from({ length: 5 }, () => row(1600)),
  // Split ₹5,000 into actual billed amounts. Three rounded thirds add an extra paisa.
  ...[1666.67, 1666.67, 1666.66].map(amount => row(amount, 'debit', 'purchase', 'shopping')),
  row(200, 'debit', 'charge', 'fees'), row(200, 'credit', 'refund', 'shopping'),
  row(300, 'credit', 'rewards', 'cashback'), row(10000, 'credit', 'debt', 'cc_bill_payment'),
  row(50, 'credit', 'adjustment', 'adjustment'),
];

const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
// jsdom does not lay out scrolling; Radix Select invokes this when focusing options.
beforeAll(() => { HTMLElement.prototype.scrollIntoView = vi.fn(); });
afterAll(() => { HTMLElement.prototype.scrollIntoView = originalScrollIntoView; });

beforeEach(() => {
  useSettingsStore.setState({ currency });
  useTransactionStore.setState({ transactions: [] });
});
afterEach(cleanup);

it('keeps verified totals visible if a group lacks currency information', async () => {
  const [card] = buildCardDetails([row(120), row(25, 'credit', 'refund')], period, currency);
  card.groupMoney.delete('credit:refund');
  render(<CardActivityDialog card={card} currency={currency} periodLabel="November 2025">
    <button>Inspect activity</button>
  </CardActivityDialog>);
  fireEvent.click(screen.getByRole('button', { name: 'Inspect activity' }));
  const credits = within(await screen.findByRole('region', { name: 'Credits' }));
  expect(credits.getByText('Not available')).toBeTruthy();
  expect(credits.getByText('₹25')).toBeTruthy();
  // Both the column total and its only spending group remain available.
  expect(within(screen.getByRole('region', { name: 'Debits' })).getAllByText('₹120')).toHaveLength(2);
});

function Harness() {
  const transactions = useTransactionStore(state => state.transactions);
  const selected = useSpendingPeriod(transactions);
  return <><SpendingPeriodControls period={selected} />
    <CardSpendingBreakdown transactions={selected.transactions} activityTransactions={selected.activityTransactions}
      period={selected.comparison?.currentPeriod ?? null} periodLabel={selected.periodLabel} /></>;
}

describe('card activity details accounting and boundaries', () => {
  it('keeps payments and adjustments in activity, not spending, and reconciles every row', () => {
    const [card] = buildCardDetails(fixture(), period, currency);
    expect(card.amount).toBe(12700);
    expect(card.cashback).toBe(300);
    expect(card.transactionCount).toBe(11);
    expect(card.activity.count).toBe(13);
    expect(card.activity.totalDebits).toBeCloseTo(13200);
    expect(card.activity.totalCredits).toBe(10550);
    expect(card.categories.find(category => category.id === 'groceries')?.amount).toBe(8000);
    expect(card.categories.find(category => category.id === 'shopping')?.amount).toBe(4800);
    expect(card.activity.debits.bankCharges).toEqual({ amount: 200, count: 1 });
    for (const groups of [card.activity.debits, card.activity.credits]) {
      expect(Object.values(groups).reduce((sum, group) => sum + group.count, 0))
        .toBe(groups === card.activity.debits ? 9 : 4);
      expect(Object.values(groups).reduce((sum, group) => sum + group.amount, 0))
        .toBeCloseTo(groups === card.activity.debits ? 13200 : 10550);
    }
  });

  it('does not double count cash advances, taxes, zero-valued or unclassified activity', () => {
    const unclassified = row(12);
    Object.defineProperty(unclassified, 'transactionSubType', { value: undefined });
    const [card] = buildCardDetails([row(80, 'debit', 'withdrawal', 'cash_withdrawal'),
      row(20, 'debit', 'charge', 'taxes'), row(0, 'credit', 'adjustment', 'adjustment'), unclassified], period, currency);
    expect(card.activity.totalDebits).toBe(112);
    expect(card.activity.count).toBe(4);
    expect(card.activity.debits.spending.amount).toBe(80);
    expect(card.activity.debits.taxes.amount).toBe(20);
    expect(card.activity.debits.unclassified.amount).toBe(12);
    expect(card.activity.credits.adjustment).toEqual({ amount: 0, count: 1 });
  });

  it('retains payment-only, adjustment-only and refund-only identities without guessing unknown ones', () => {
    const cards = buildCardDetails([row(10), row(30, 'credit', 'refund').cloneWith({ cardLastFour: '2222' }),
      row(100, 'credit', 'debt', 'cc_bill_payment').cloneWith({ cardLastFour: '3333' }),
      row(50, 'credit', 'adjustment', 'adjustment').cloneWith({ cardLastFour: '4444' }),
      row(20).cloneWith({ cardIssuer: undefined, cardLastFour: undefined })], period, currency);
    expect(cards).toHaveLength(5);
    expect(cards.find(card => card.label === 'Issuer ****2222')?.amount).toBe(-30);
    expect(cards.find(card => card.label === 'Issuer ****3333')?.transactionCount).toBe(0);
    expect(cards.find(card => card.label === 'Issuer ****4444')?.activity.count).toBe(1);
    expect(cards.find(card => card.key === '__unknown_card')?.amount).toBe(20);
    expect(cards.filter(card => card.amount <= 0).every(card => !card.percentage || card.percentage <= 0)).toBe(true);
  });

  it('filters all activity to the same source and inclusive selected calendar window', () => {
    const cards = buildCardDetails([row(10).cloneWith({ date: new Date(2025, 10, 1).toISOString() }),
      row(20, 'credit', 'debt', 'cc_bill_payment').cloneWith({ date: period.end.toISOString() }),
      row(100).cloneWith({ date: new Date(2025, 11, 1).toISOString() }),
      row(100).cloneWith({ date: new Date(2025, 9, 31).toISOString() }),
      row(100).cloneWith({ sourceType: SourceType.Bank })], period, currency);
    expect(cards).toHaveLength(1);
    expect(cards[0].amount).toBe(10);
    expect(cards[0].activity.count).toBe(2);
    expect(cards[0].activity.totalCredits).toBe(20);
  });

  it('checks billed currency, not original foreign units, and preserves unrelated usable totals', () => {
    const foreign = row(10).cloneWith({ localCurrency: { code: 'USD', symbol: '$', name: 'US Dollar' } });
    const originalForeign = row(20).cloneWith({ originalCurrency: { code: 'USD', symbol: '$', name: 'US Dollar' }, originalAmount: 1 });
    const cards = buildCardDetails([foreign, originalForeign, row(40, 'credit', 'debt', 'cc_bill_payment'),
      row(30).cloneWith({ cardLastFour: '2222' })], period, currency);
    const mixed = cards.find(card => card.label === 'Issuer ****1234')!;
    expect(mixed.spendingReadiness.status).toBe('blocked');
    expect(formatCheckedMoney(mixed.amount, mixed.spendingReadiness, currency)).toBe('Not available');
    expect(mixed.creditReadiness.status).toBe('ready');
    expect(cards.find(card => card.label === 'Issuer ****2222')?.spendingReadiness.status).toBe('ready');
    // Missing currency is a legacy/readiness boundary, not a supported new Transaction write.
    const legacy = row(10);
    Object.defineProperty(legacy, 'localCurrency', { value: undefined });
    const [missing] = buildCardDetails([legacy], period,
      { code: 'EUR', symbol: '€', name: 'Euro' });
    expect(missing.spendingReadiness).toMatchObject({ status: 'ready', currency: { code: 'EUR' } });
    const [invalid] = buildCardDetails([row(NaN)], period, currency);
    expect(invalid.spendingReadiness.status).toBe('blocked');
  });
});

describe('card details modal interaction', () => {
  const usd = { code: 'USD', symbol: '$', name: 'US Dollar' };

  it('uses the billed currency for empty cashback and credit totals even with a different original currency', () => {
    useTransactionStore.setState({ transactions: [row(25).cloneWith({
      localCurrency: usd, originalCurrency: currency, originalAmount: 2100,
    })] });
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'View details for Issuer ****1234' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText('Cashback deducted').parentElement?.textContent).toContain('$0');
    expect(dialog.getByRole('region', { name: 'Credits' }).textContent).toContain('$0');
    expect(dialog.queryByText('₹0')).toBeNull();
  });

  it('uses the payment currency for a payment-only card and keeps it out of net spending', () => {
    useTransactionStore.setState({ transactions: [row(400), row(25, 'credit', 'debt', 'cc_bill_payment')
      .cloneWith({ cardLastFour: '5678', localCurrency: usd })] });
    render(<Harness />);
    const payment = screen.getByRole('button', { name: 'View details for Issuer ****5678' });
    expect(payment.textContent).toContain('$0');
    expect(screen.getByText('Net card spending').nextElementSibling?.textContent).toBe('₹400');
    fireEvent.click(payment);
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText('Net spending').nextElementSibling?.textContent).toBe('$0');
    expect(dialog.getByRole('region', { name: 'Debits' }).textContent).toContain('$0');
    expect(dialog.getByRole('region', { name: 'Credits' }).textContent).toContain('$25');
  });

  it('orders amounts within currencies, keeps conflicted categories separate and never invents a zero currency', () => {
    useTransactionStore.setState({ transactions: [
      row(25).cloneWith({ localCurrency: usd }), row(10, 'debit', 'purchase', 'shopping'),
      row(400, 'debit', 'purchase', 'dining'), row(500, 'debit', 'purchase', 'travel'),
      row(1000, 'debit', 'purchase', 'travel').cloneWith({ localCurrency: usd }),
    ] });
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'View details for Issuer ****1234' }));
    const dialog = within(screen.getByRole('dialog'));
    const items = dialog.getAllByRole('listitem').map(item => item.textContent);
    expect(items).toEqual([expect.stringContaining('₹400'), expect.stringContaining('₹10'),
      expect.stringContaining('$25'), expect.stringContaining('Not available')]);
    expect(dialog.getByText('Subtotal').parentElement?.textContent).toContain('Not available');
    expect(dialog.getByText('No recorded credits')).toBeTruthy();
    expect(dialog.getByText('No recorded cashback')).toBeTruthy();
    expect(dialog.queryByText('₹0')).toBeNull();
  });

  it('opens the full breakdown without inline expansion and closes with focus restored', async () => {
    const user = userEvent.setup();
    useTransactionStore.setState({ transactions: fixture() });
    render(<Harness />);
    expect(document.querySelector('details')).toBeNull();
    expect(screen.queryByText('Spending breakdown')).toBeNull();
    const trigger = screen.getByRole('button', { name: 'View details for Issuer ****1234' });
    trigger.focus();
    await user.keyboard('{Enter}');
    const dialog = screen.getByRole('dialog', { name: 'Issuer ****1234' });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(within(dialog).getByText('11 spending transactions')).toBeTruthy();
    expect(within(dialog).getByText('13 transactions')).toBeTruthy();
    expect(within(dialog).getByText('Bill payments (1)')).toBeTruthy();
    expect(within(dialog).getByText('Sep 2025 - Nov 2025 · Card details')).toBeTruthy();
    expect(within(dialog).getByRole('region', { name: 'Debits' })).toBeTruthy();
    expect(dialog.querySelectorAll('.overflow-y-auto')).toHaveLength(1);
    expect(dialog.querySelector('.sm\\:grid-cols-2')).toBeTruthy();
    await user.keyboard('{Tab}{Tab}{Tab}{Tab}{Tab}');
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    await user.click(trigger);
    await user.click(screen.getByRole('button', { name: 'Close card details' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('updates open details after edits and closes when the selected card disappears', () => {
    const transaction = row(100);
    useTransactionStore.setState({ transactions: [transaction] });
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'View details for Issuer ****1234' }));
    act(() => useTransactionStore.setState({ transactions: [transaction.cloneWith({ amount: 200 })] }));
    expect(within(screen.getByRole('dialog')).getAllByText(formatCurrency(200, currency)).length).toBeGreaterThan(0);
    act(() => useTransactionStore.setState({ transactions: [] }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows activity-only cards even with no spending rows and preserves zero groups', () => {
    useTransactionStore.setState({ transactions: [row(1000, 'credit', 'debt', 'cc_bill_payment'),
      row(0, 'credit', 'adjustment', 'adjustment')] });
    render(<Harness />);
    expect(screen.getByText('Activity only')).toBeTruthy();
    expect(screen.getByText('No recorded spending')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'View details for Issuer ****1234' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText('Adjustments (1)')).toBeTruthy();
    expect(dialog.getByText('Bill payments (1)')).toBeTruthy();
    expect(dialog.getByText('No recorded debits')).toBeTruthy();
  });

  it('changes the selected period for both spending and activity without pulling in bank rows', async () => {
    const user = userEvent.setup();
    useTransactionStore.setState({ transactions: [row(100).cloneWith({ date: '2025-09-15' }),
      row(200), row(500, 'credit', 'debt', 'cc_bill_payment'),
      row(900).cloneWith({ sourceType: SourceType.Bank })] });
    render(<Harness />);
    const select = screen.getByRole('combobox', { name: 'Period length' });
    select.focus();
    await user.keyboard('{ArrowDown}');
    await user.click(screen.getByRole('option', { name: '1 month' }));
    await user.click(screen.getByRole('button', { name: 'View details for Issuer ****1234' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText('Nov 2025 · Card details')).toBeTruthy();
    expect(dialog.getByText('1 spending transaction')).toBeTruthy();
    expect(dialog.getByText('2 transactions')).toBeTruthy();
    expect(dialog.getAllByText(formatCurrency(200, currency)).length).toBeGreaterThan(0);
    expect(dialog.queryByText(formatCurrency(900, currency))).toBeNull();
    expect(dialog.queryByText(formatCurrency(300, currency))).toBeNull();
  });

  it('does not hide a usable card or credit column when other billed currencies conflict', () => {
    useTransactionStore.setState({ transactions: [row(20), row(10).cloneWith({
      localCurrency: { code: 'USD', symbol: '$', name: 'US Dollar' } }),
      row(50, 'credit', 'debt', 'cc_bill_payment'), row(30).cloneWith({ cardLastFour: '2222' })] });
    render(<Harness />);
    expect(screen.getAllByText('Not available').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'View details for Issuer ****2222' }).textContent).toContain(formatCurrency(30, currency));
    fireEvent.click(screen.getByRole('button', { name: 'View details for Issuer ****1234' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getAllByText(/Cannot combine billed currencies/).length).toBeGreaterThan(0);
    const credits = within(dialog).getByRole('region', { name: 'Credits' });
    expect(within(credits).getAllByText(formatCurrency(50, currency))).toHaveLength(2);
  });
});
