import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { CategoryPieChart } from '@/components/dashboard/CategoryPieChart';
import { makeTransaction, makeCategory } from '@tests/unit/factories';
import { SourceType } from '@/types';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { prepareCardSpend } from '@/components/creditCard/spendingAggregation';
import { buildCategorySpendingSummary, buildPieChartData } from '@/components/dashboard/categoryPieChartData';

vi.mock('react-chartjs-2', () => ({ Pie: ({ data }: { data: { labels: string[]; datasets: { data: number[] }[] } }) =>
  <div data-testid="category-pie" data-values={JSON.stringify(data.datasets[0].data)}>{data.labels.map(label => <span key={label}>{label}</span>)}</div> }));
const row = (amount: number, category: string, sub = 'purchase', type: 'debit' | 'credit' = 'debit', sourceType = SourceType.CreditCard) =>
  makeTransaction({ amount, category: makeCategory(category), transactionSubType: sub, type, sourceType, date: '2025-11-15' });
beforeEach(() => useSettingsStore.setState({ currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' } }));
afterEach(cleanup);

it('reconciles positive categories and card cashback without confusing spending with bank outflow', async () => {
  const rows = [row(8000, 'dining'), row(5000, 'shopping'), row(300, 'cashback', 'rewards', 'credit'), row(9000, 'cc_bill_payment', 'debt', 'credit')];
  render(<CategoryPieChart transactions={rows} />);
  const summary = within(screen.getByLabelText('Spending reconciliation'));
  expect(summary.getByText('₹13,000')).toBeTruthy();
  expect(summary.getByText('Card cashback deducted')).toBeTruthy();
  expect(summary.getByText('₹300')).toBeTruthy();
  expect(summary.getByText('₹12,700')).toBeTruthy();
  expect(prepareCardSpend(rows).total).toBe(12700);
  expect(screen.queryByText(/Gross spend per category/i)).toBeNull();
  expect(screen.queryByText(/15 Nov 2025/)).toBeNull();
  expect(screen.queryByText(/All imported dates/)).toBeNull();
  fireEvent.focus(screen.getByRole('button', { name: 'About category shares' }));
  expect((await screen.findByRole('tooltip')).textContent).toContain('positive category totals');
});

it('keeps negative category offsets outside the pie and explains them without subtracting category refunds twice', () => {
  render(<CategoryPieChart transactions={[row(9000, 'dining'), row(1000, 'dining', 'refund', 'credit'), row(5000, 'shopping'),
    row(1000, 'travel', 'refund', 'credit'), row(300, 'cashback', 'rewards', 'credit')]} />);
  expect(JSON.parse(screen.getByTestId('category-pie').getAttribute('data-values')!)).toEqual(expect.arrayContaining([8000, 5000]));
  expect(screen.getByText('₹11,700')).toBeTruthy();
  const toggle = screen.getByText('Refunds exceeding purchases');
  fireEvent.click(toggle);
  expect(toggle.closest('details')?.open).toBe(true);
  expect(screen.getByText('Travel')).toBeTruthy();
  expect(screen.getByText('-₹1,000')).toBeTruthy();
});

it.each(['refund', 'cashback'])('retains negative %s-only spending without a pie or positive refund/cashback slice', kind => {
  const rows = kind === 'refund' ? [row(40, 'shopping', 'refund', 'credit'), row(20, 'cashback', 'rewards', 'credit')]
    : [row(60, 'cashback', 'rewards', 'credit')];
  render(<CategoryPieChart transactions={rows} />);
  expect(screen.queryByTestId('category-pie')).toBeNull();
  expect(screen.getByText('No positive category spending')).toBeTruthy();
  expect(screen.getByText('-₹60')).toBeTruthy();
});

it('distinguishes recorded zero-net spending from no spending activity and does not deduct bank cashback', () => {
  const view = render(<CategoryPieChart transactions={[row(100, 'shopping'), row(100, 'shopping', 'refund', 'credit'),
    row(50, 'cashback', 'rewards', 'credit', SourceType.Bank)]} />);
  expect(screen.getByText('Net spending')).toBeTruthy();
  expect(within(screen.getByText('Net spending').parentElement!).getByText('₹0')).toBeTruthy();
  expect(screen.queryByText('Card cashback deducted')).toBeNull();
  expect(screen.getByText('No positive category spending')).toBeTruthy();
  view.rerender(<CategoryPieChart transactions={[row(100, 'transfer', 'self_transfer')]} />);
  expect(screen.getByText('No recorded spending activity')).toBeTruthy();
  expect(screen.queryByTestId('category-pie')).toBeNull();
});

it('uses identical dated scope for categories, cashback and net totals, preserving serialized-date support', () => {
  const dated = row(100, 'dining');
  Object.defineProperty(dated, 'date', { value: '2025-11-15T12:30:00+05:30' });
  const invalid = row(9000, 'cashback', 'rewards', 'credit');
  Object.defineProperty(invalid, 'date', { value: new Date(NaN) });
  const summary = buildCategorySpendingSummary([dated, row(20, 'cashback', 'rewards', 'credit'), invalid]);
  expect(summary).toMatchObject({ byCategory: { dining: 100 }, positiveTotal: 100, cardCashback: 20, netSpending: 80, excludedDates: 1 });
  expect(summary.positiveTotal - summary.categoryDeduction - summary.cardCashback).toBe(summary.netSpending);
  expect(buildCategorySpendingSummary([invalid])).toMatchObject({ period: null, hasActivity: false, excludedDates: 1 });
});

it('keeps the genuine Other category distinct from the positive-category remainder and excludes negative groups from shares', () => {
  const categories = { other: 1000, ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`category-${i}`, 100 - i])), travel: -400 };
  const pie = buildPieChartData(categories, id => ({ name: id === 'other' ? 'Other' : id }), 8);
  expect(pie.labels.some(label => label.startsWith('Other ('))).toBe(true);
  expect(pie.labels.some(label => label.startsWith('Other categories ('))).toBe(true);
  expect(pie.labels.some(label => label.startsWith('travel'))).toBe(false);
  expect(pie.data.reduce((sum, amount) => sum + amount, 0)).toBe(1955);
  expect(pie.labels).toContain(`Other (${(1000 / 1955 * 100).toFixed(1)}%)`);
});

it('includes bank and card purchases/refunds without confusing bank receipts or bill payments with spending', () => {
  const rows = [row(100, 'groceries', 'purchase', 'debit', SourceType.Bank), row(200, 'groceries'),
    row(20, 'groceries', 'refund', 'credit', SourceType.Bank), row(30, 'groceries', 'refund', 'credit'),
    row(10, 'cashback', 'rewards', 'credit'), row(50, 'cashback', 'rewards', 'credit', SourceType.Bank),
    row(400, 'cc_bill_payment', 'debt', 'debit', SourceType.Bank)];
  const summary = buildCategorySpendingSummary(rows);
  expect(summary).toMatchObject({ byCategory: { groceries: 250 }, positiveTotal: 250, categoryDeduction: 0,
    cardCashback: 10, netSpending: 240 });
});
