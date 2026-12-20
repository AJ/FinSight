import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DimensionalAnalysisView } from '@/components/creditCard/DimensionalAnalysisView';
import { SpendingBarChart } from '@/components/creditCard/SpendingBarChart';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { makeTransaction, makeCategory } from '@tests/unit/factories';
import { SourceType } from '@/types';
import { getCategoryById } from '@/lib/categorization/categories';

import { installChartCanvas } from './chartCanvas';
const bar = installChartCanvas();

const currency = { code: 'USD', symbol: '$', name: 'US Dollar' };
const row = (amount: number, subtype = 'purchase') => makeTransaction({ amount,
  type: subtype === 'refund' || subtype === 'rewards' || subtype === 'debt' ? 'credit' : 'debit',
  transactionSubType: subtype, category: makeCategory(subtype === 'rewards' ? 'cashback' : 'shopping'),
  sourceType: SourceType.CreditCard, currency });
beforeEach(() => {
  useSettingsStore.setState({ currency });
  // Radix Select uses browser APIs that jsdom does not implement.
  Element.prototype.scrollIntoView ??= vi.fn();
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.releasePointerCapture ??= () => {};
});
afterEach(cleanup);

describe('Spending Breakdown selected-record presentation', () => {
  it('reconciles groups, positive cashback deduction and net total without needing statements', () => {
    render(<DimensionalAnalysisView transactions={[row(1000), row(200, 'refund'), row(50, 'rewards'), row(900, 'debt')]} periodLabel="Nov 2025" />);
    const reconciliation = screen.getByLabelText('Analysis reconciliation');
    expect(reconciliation.textContent).toContain('Grouped spending after refunds$800');
    expect(reconciliation.textContent).toContain('Cashback deduction');
    expect(reconciliation.textContent).toContain('$50');
    expect(reconciliation.textContent).toContain('Net card spending$750');
    expect(screen.getByText('2 grouped transactions · Payments excluded')).toBeTruthy();
    expect(screen.queryByText('$900')).toBeNull();
    expect(screen.getAllByRole('combobox')).toHaveLength(1);
    expect(within(screen.getByRole('group', { name: 'Visualization' })).getAllByRole('button')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Bar chart' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Table' }));
    expect(screen.getAllByRole('columnheader').map(el => el.textContent)).toEqual(['Group', 'Net spending', 'Transactions']);
    expect(screen.getAllByRole('rowheader').map(el => el.textContent)).toEqual(['Shopping']);
    expect(screen.getByRole('rowheader', { name: 'Shopping' }).parentElement!.textContent).toContain('$800');
    fireEvent.click(screen.getByRole('button', { name: 'Net spending' }));
    expect(screen.getAllByRole('rowheader')[0].textContent).toBe('Shopping');
    fireEvent.click(screen.getByRole('button', { name: 'Net spending' }));
    expect(screen.getAllByRole('rowheader')[0].textContent).toBe('Shopping');
    expect(screen.getByRole('button', { name: 'Table' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('distinguishes missing activity, actual cancellation and cashback-only activity', () => {
    const view = render(<DimensionalAnalysisView transactions={[]} periodLabel="Oct 2025" />);
    expect(screen.getByText('No spending recorded')).toBeTruthy();
    view.rerender(<DimensionalAnalysisView transactions={[row(100), row(100, 'refund')]} periodLabel="Oct 2025" />);
    expect(screen.getByLabelText('Analysis reconciliation').textContent).toContain('Net card spending$0');
    view.rerender(<DimensionalAnalysisView transactions={[row(40, 'rewards')]} periodLabel="Oct 2025" />);
    expect(screen.getByLabelText('Analysis reconciliation').textContent).toContain('Net card spending-$40');
    expect(screen.getByText('No grouped spending in this period')).toBeTruthy();
  });

  it('keeps every chart group and correctly separates numeric and category axes', () => {
    render(<DimensionalAnalysisView transactions={[
      row(100).cloneWith({ category: 'groceries' }),
      row(600).cloneWith({ category: 'dining' }),
      row(3000), row(10000).cloneWith({ category: 'education' }),
    ]} periodLabel="Nov 2025" />);
    const props = bar.mock.lastCall![0] as { data: { labels: string[]; datasets: { data: number[] }[] }; options: { indexAxis: string; animation: boolean; scales: { x: { type: string; beginAtZero: boolean }; y: { type: string } } } };
    expect(props.data.labels).toHaveLength(4);
    expect(props.data.datasets[0].data).toEqual([10000, 3000, 600, 100]);
    expect(props.data.labels).toEqual(['Education', 'Shopping', 'Dining', 'Groceries']);
    fireEvent.click(screen.getByRole('button', { name: 'Table' }));
    expect(screen.getAllByRole('rowheader').map(el => el.textContent)).toEqual(props.data.labels);
    expect(props.options.scales.x).toMatchObject({ type: 'linear', beginAtZero: true });
    expect(props.options.scales.y.type).toBe('category');
    expect(props.options.animation).toBe(false);
    expect(screen.queryByRole('button', { name: /pie/i })).toBeNull();
  });

  it('keeps refund-only and cancelled categories, excludes bank rows and sorts signed values', () => {
    render(<DimensionalAnalysisView transactions={[row(100), row(100, 'refund'),
      row(70, 'refund').cloneWith({ category: 'travel' }),
      row(999).cloneWith({ sourceType: SourceType.Bank })]} periodLabel="Nov 2025" />);
    const props = bar.mock.lastCall![0];
    expect(props.data.datasets[0].data).toEqual([0, -70]);
    fireEvent.click(screen.getByRole('button', { name: 'Table' }));
    expect(screen.getByRole('rowheader', { name: 'Shopping' }).parentElement!.textContent).toContain('$0');
    expect(screen.getByRole('rowheader', { name: 'Travel' }).parentElement!.textContent).toContain('-$70');
    expect(screen.getByLabelText('Analysis reconciliation').textContent).toContain('Net card spending-$70');
  });

  it('offers only approved groupings and explicitly shows zero international spending', async () => {
    const user = userEvent.setup();
    render(<DimensionalAnalysisView transactions={[row(1000), row(200, 'refund'), row(50, 'rewards')]} periodLabel="Nov 2025" />);
    expect(screen.getByRole('combobox', { name: 'Group by' }).textContent).toContain('Category');
    await user.click(screen.getByRole('combobox', { name: 'Group by' }));
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Category', 'Merchant', 'Domestic / International']);
    await user.click(screen.getByRole('option', { name: 'Domestic / International' }));
    expect(bar.mock.lastCall![0].data.labels).toEqual(['Domestic', 'International']);
    expect(bar.mock.lastCall![0].data.datasets[0].data).toEqual([800, 0]);
    await user.click(screen.getByRole('button', { name: 'Table' }));
    const international = screen.getByRole('rowheader', { name: 'International' }).parentElement!;
    expect(within(international).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['$0', '—Original currencies are not combined', '0']);
    expect(screen.getByLabelText('Analysis reconciliation').textContent).toContain('Net card spending$750');
  });

  it('keeps every merchant, existing name matching and full description fallback', async () => {
    const user = userEvent.setup();
    const transactions = Array.from({ length: 12 }, (_, index) => row(100 + index).cloneWith({ merchant: `Merchant ${String.fromCharCode(65 + index)}` }));
    transactions.push(row(20, 'refund').cloneWith({ merchant: 'merchant a' }),
      row(30).cloneWith({ merchant: undefined, description: 'Full fallback description 123' }), row(50, 'rewards'));
    const before = transactions.map(transaction => transaction.toJSON());
    render(<DimensionalAnalysisView transactions={transactions} periodLabel="Nov 2025" />);
    await user.click(screen.getByRole('combobox', { name: 'Group by' }));
    await user.click(screen.getByRole('option', { name: 'Merchant' }));
    expect(bar.mock.lastCall![0].data.labels).toHaveLength(10);
    expect(screen.getByText('Showing 10 of 13 merchants · Largest absolute net amounts')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Show all merchants' }).getAttribute('data-variant')).toBe('outline');
    expect(screen.getByRole('button', { name: 'Show all merchants' }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByLabelText('Analysis reconciliation').textContent).toContain('Net card spending$1,226');
    await user.click(screen.getByRole('button', { name: 'Show all merchants' }));
    expect(screen.getByRole('button', { name: 'Show top 10' }).getAttribute('aria-expanded')).toBe('true');
    const chart = bar.mock.lastCall![0].data;
    expect(chart.labels).toHaveLength(13);
    expect(chart.labels).toContain('Full fallback description 123');
    expect(chart.labels).not.toContain('Other merchants');
    expect(chart.datasets[0].data.reduce((sum: number, amount: number) => sum + amount, 0)).toBe(1276);
    await user.click(screen.getByRole('button', { name: 'Table' }));
    expect(screen.getAllByRole('rowheader').map(header => header.textContent)).toEqual(chart.labels);
    expect(screen.getByLabelText('Analysis reconciliation').textContent).toContain('Net card spending$1,226');
    expect(transactions.map(transaction => transaction.toJSON())).toEqual(before);
  });

  it('uses billed amounts for international groups and retains original-currency labels', async () => {
    const user = userEvent.setup();
    render(<DimensionalAnalysisView transactions={[row(5000).cloneWith({ isInternational: true,
      originalCurrency: currency, originalAmount: 50 }), row(200), row(25, 'rewards')]} periodLabel="Nov 2025" />);
    await user.click(screen.getByRole('combobox', { name: 'Group by' }));
    await user.click(screen.getByRole('option', { name: 'Domestic / International' }));
    expect(bar.mock.lastCall![0].data.labels).toEqual(['Domestic', 'International']);
    expect(bar.mock.lastCall![0].data.datasets.map((dataset: { data: number[] }) => dataset.data)).toEqual([[200, 0], [0, 5000]]);
    expect(bar.mock.lastCall![0].data.datasets[1].label).toBe('USD');
    expect(screen.getByLabelText('Analysis reconciliation').textContent).toContain('Net card spending$5,175');
  });

  it('keeps category colors stable when the period adds or removes categories', () => {
    const shopping = row(100);
    const view = render(<DimensionalAnalysisView transactions={[shopping]} periodLabel="One month" />);
    const first = bar.mock.lastCall![0].data.datasets[0].backgroundColor[0];
    expect(first).toBe(getCategoryById('shopping')!.color);
    view.rerender(<DimensionalAnalysisView transactions={[row(200).cloneWith({ category: 'dining' }), shopping]} periodLabel="Three months" />);
    const data = bar.mock.lastCall![0].data;
    expect(data.datasets[0].backgroundColor[data.labels.indexOf('Shopping')]).toBe(first);
    expect(data.datasets[0].backgroundColor[data.labels.indexOf('Dining')]).toBe(getCategoryById('dining')!.color);
  });

  it('ranks material refund-only merchants by magnitude without changing full totals or table rows', async () => {
    const user = userEvent.setup();
    const transactions = Array.from({ length: 12 }, (_, index) => row(index + 1).cloneWith({ merchant: `Shop ${index}` }));
    transactions.push(row(1000, 'refund').cloneWith({ merchant: 'Refund only' }),
      row(5).cloneWith({ merchant: 'Cancelled' }), row(5, 'refund').cloneWith({ merchant: 'Cancelled' }));
    const view = render(<DimensionalAnalysisView transactions={transactions} periodLabel="One month" />);
    await user.click(screen.getByRole('combobox', { name: 'Group by' }));
    await user.click(screen.getByRole('option', { name: 'Merchant' }));
    const data = bar.mock.lastCall![0].data;
    expect(data.labels).toHaveLength(10);
    expect(data.labels[0]).toBe('Refund only');
    expect(data.datasets[0].data[0]).toBe(-1000);
    expect(new Set(data.datasets[0].backgroundColor).size).toBeGreaterThan(1);
    const refundColor = data.datasets[0].backgroundColor[0];
    expect(screen.getByLabelText('Analysis reconciliation').textContent).toContain('Net card spending-$922');
    await user.click(screen.getByRole('button', { name: 'Table' }));
    expect(screen.getAllByRole('rowheader')).toHaveLength(14);
    expect(screen.getByRole('rowheader', { name: 'Cancelled' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Bar chart' }));
    await user.click(screen.getByRole('button', { name: 'Show all merchants' }));
    expect(bar.mock.lastCall![0].data.labels).toHaveLength(14);
    await user.click(screen.getByRole('button', { name: 'Show top 10' }));
    expect(bar.mock.lastCall![0].data.labels).toHaveLength(10);
    view.rerender(<DimensionalAnalysisView transactions={[transactions[12]]} periodLabel="Another month" />);
    expect(bar.mock.lastCall![0].data.datasets[0].backgroundColor[0]).toBe(refundColor);
    expect(screen.queryByRole('button', { name: 'Show all merchants' })).toBeNull();
  });

  it('bounds merchant label width but retains full tooltip labels and row-based interaction', () => {
    const label = 'A merchant name long enough to consume the entire chart width';
    render(<SpendingBarChart data={[{ key: 'long', label, amount: 0, percentage: null, transactionCount: 1 }]} limitLabelWidth />);
    const props = bar.mock.lastCall![0];
    expect(props.data.labels).toEqual([label]);
    expect(props.data.datasets[0].maxBarThickness).toBe(28);
    expect(props.options.interaction).toEqual({ mode: 'nearest', axis: 'y', intersect: false });
    const scale = { width: 500, chart: { width: 600 }, ctx: { measureText: (text: string) => ({ width: text.length * 8 }) }, getLabelForValue: () => label };
    props.options.scales.y.afterFit(scale);
    expect(scale.width).toBe(180);
    const tick = props.options.scales.y.ticks.callback.call(scale, 0);
    expect(tick.endsWith('…')).toBe(true);
    expect(tick.length * 8).toBeLessThanOrEqual(164);
  });

  it('renders more than ten groups and resolves category ticks to full labels, not indexes', () => {
    const data = Array.from({ length: 12 }, (_, index) => ({ key: `holder-${index}`, label: `Full holder name ${index}`, amount: index === 0 ? -200 : index * 100, percentage: null, transactionCount: 1 }));
    render(<SpendingBarChart data={data} />);
    const props = bar.mock.lastCall![0];
    expect(props.data.labels).toEqual(data.map(item => item.label));
    expect(props.options.scales.y.ticks.callback.call({ getLabelForValue: (index: number) => data[index].label }, 11)).toBe('Full holder name 11');
    expect(screen.getByRole('region').firstElementChild?.getAttribute('style')).toContain('576px');
  });
});
