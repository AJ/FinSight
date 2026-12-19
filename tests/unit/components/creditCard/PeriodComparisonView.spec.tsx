import { CategoryComparisonChart } from '@/components/creditCard/CategoryComparisonChart';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { PeriodComparisonView } from '@/components/creditCard/PeriodComparisonView';
import { computePeriodComparison } from '@/components/creditCard/periodComparison';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { SourceType } from '@/types';
import { formatCurrency } from '@/lib/currencyFormatter';
import { makeCategory, makeTransaction } from '@tests/unit/factories';

const { bar } = vi.hoisted(() => ({ bar: vi.fn() }));
vi.mock('react-chartjs-2', () => ({ Bar: (props: unknown) => { bar(props); return <canvas aria-label="Comparison test chart" />; } }));

const currency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const row = (amount: number, subtype = 'purchase', category = 'groceries', date = '2025-03-10') =>
  makeTransaction({ amount, date, transactionSubType: subtype, category: makeCategory(category),
    type: ['refund', 'rewards', 'debt'].includes(subtype) ? 'credit' : 'debit',
    sourceType: SourceType.CreditCard });
const comparison = (rows: ReturnType<typeof row>[]) =>
  computePeriodComparison(rows, 1, new Date(2025, 2, 15));

const initialCurrency = useSettingsStore.getState().currency;
beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2025, 2, 15));
  useSettingsStore.setState({ currency });
  bar.mockClear();
});
afterEach(() => { cleanup(); useSettingsStore.setState({ currency: initialCurrency }); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('PeriodComparisonView using its parent-selected period', () => {
  it('renders net amounts, separate cashback and monetary/percentage changes without independent selectors', () => {
    const data = comparison([row(1000), row(200, 'refund'), row(50, 'rewards', 'cashback'),
      row(900, 'debt', 'cc_bill_payment'), row(500, 'purchase', 'groceries', '2025-02-10')]);
    const { container } = render(<PeriodComparisonView comparison={data} />);
    expect(container.textContent).toContain(formatCurrency(750, currency));
    expect(container.textContent).toContain('+' + formatCurrency(250, currency));
    expect(container.textContent).toContain('+50.0%');
    expect(screen.getByText('Cashback deduction').parentElement!.textContent).toContain(formatCurrency(-50, currency));
    expect(container.textContent).not.toContain(formatCurrency(900, currency));
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(container.querySelector('[title]')).toBeNull();
  });

  it('withholds changes for an absent previous period', () => {
    const { container } = render(<PeriodComparisonView comparison={comparison([row(100)])} />);
    expect(container.textContent).not.toContain('+' + formatCurrency(100, currency));
    expect(container.textContent).not.toContain('0.0%');
    expect(screen.getAllByRole('button', { name: 'Percentage change unavailable' })).toHaveLength(2);
    expect(screen.getAllByText('No spending recorded')).toHaveLength(2);
  });

  it('keeps the monetary change when recorded previous activity nets to zero', () => {
    render(<PeriodComparisonView comparison={comparison([
      row(100), row(50, 'purchase', 'groceries', '2025-02-10'), row(50, 'refund', 'groceries', '2025-02-10'),
    ])} />);
    expect(screen.getAllByRole('button', { name: 'Percentage change unavailable' })).toHaveLength(2);
    expect(screen.queryByText('Not comparable')).toBeNull();
    expect(screen.getByText('Change').parentElement!.textContent).toContain('+' + formatCurrency(100, currency));
  });

  it('leaves the current period empty in both views instead of reporting a complete decline', async () => {
    render(<PeriodComparisonView comparison={comparison([row(100, 'purchase', 'groceries', '2025-02-10')])} />);
    const cells = within(screen.getByRole('rowheader', { name: 'Groceries' }).parentElement!).getAllByRole('cell');
    expect(cells.map(cell => cell.textContent)).toEqual(['₹100', 'No spending recorded', 'N/A', 'N/A']);
    fireEvent.focus(within(cells[3]).getByRole('button'));
    expect((await screen.findByRole('tooltip')).textContent).toContain('No spending was recorded in the current period');
    fireEvent.click(screen.getByRole('button', { name: 'Bar chart' }));
    expect(bar.mock.lastCall![0].data.datasets[1].data).toEqual([null]);
    expect(screen.getByLabelText('Comparison periods').textContent).toContain('Current · Mar 2025 · No spending recorded');
  });

  it('reports a complete decline when another category has current spending', () => {
    render(<PeriodComparisonView comparison={comparison([
      row(100, 'purchase', 'groceries', '2025-02-10'), row(40, 'purchase', 'dining'),
    ])} />);
    const cells = within(screen.getByRole('rowheader', { name: 'Groceries' }).parentElement!).getAllByRole('cell');
    expect(cells.map(cell => cell.textContent)).toEqual(['₹100', '₹0', '-₹100', '-100.0%']);
  });

  it('retains negative category amounts and explains the negative-baseline formula', async () => {
    const { container } = render(<PeriodComparisonView comparison={comparison([
      row(60, 'refund', 'shopping'), row(20, 'refund', 'shopping', '2025-02-10'),
    ])} />);
    expect(container.textContent).toContain(formatCurrency(-60, currency));
    expect(container.textContent).toContain(formatCurrency(-40, currency));
    const buttons = screen.getAllByRole('button', { name: '-200.0% change from a negative baseline' });
    expect(buttons).toHaveLength(2);
    fireEvent.focus(buttons[0]);
    expect((await screen.findByRole('tooltip')).textContent).toContain('absolute previous amount');
    expect(screen.queryByRole('button', { name: 'Percentage change unavailable' })).toBeNull();
  });

  it('updates when the parent passes changed transactions or a different period', () => {
    const { container, rerender } = render(<PeriodComparisonView comparison={comparison([row(100)])} />);
    expect(container.textContent).toContain(formatCurrency(100, currency));
    rerender(<PeriodComparisonView comparison={comparison([row(100), row(60, 'refund')])} />);
    expect(container.textContent).toContain(formatCurrency(40, currency));
    rerender(<PeriodComparisonView comparison={computePeriodComparison([
      row(80, 'purchase', 'groceries', '2024-11-10'),
    ], 3, new Date(2024, 10, 30))} />);
    expect(container.textContent).toContain('Sep 2024 - Nov 2024');
    expect(container.textContent).toContain(formatCurrency(80, currency));
    expect(screen.queryByText('Month in progress')).toBeNull();
  });

  it('explains an absent period without fabricating dates', () => {
    render(<PeriodComparisonView comparison={null} />);
    expect(screen.getByText('No dated card transactions available for comparison.')).toBeTruthy();
    expect(screen.queryByText('Current')).toBeNull();
  });

  it('retains cashback-only activity', () => {
    render(<PeriodComparisonView comparison={comparison([row(50, 'rewards', 'cashback')])} />);
    expect(screen.getByText('Cashback deduction')).toBeTruthy();
    expect(screen.queryByText('No spending recorded in either period.')).toBeNull();
    expect(within(screen.getByText('Current net spending').parentElement!).getByText(formatCurrency(-50, currency))).toBeTruthy();
  });

  it('distinguishes cancellation from a missing prior period', () => {
    render(<PeriodComparisonView comparison={comparison([row(100), row(100, 'refund')])} />);
    expect(within(screen.getByText('Current net spending').parentElement!).getByText(formatCurrency(0, currency))).toBeTruthy();
    expect(within(screen.getByText('Previous net spending').parentElement!).getByText('No spending recorded')).toBeTruthy();
    expect(screen.getByText('Change').parentElement!.textContent).toContain('N/A');
    expect(screen.getByText('Month in progress')).toBeTruthy();
  });

  it('shows paired signed amounts, one-period categories and separate cashback without changing summary totals', () => {
    const data = comparison([row(1000), row(200, 'refund'), row(50, 'rewards', 'cashback'),
      row(60, 'refund', 'shopping'), row(400, 'purchase', 'dining', '2025-02-10'),
      row(20, 'rewards', 'cashback', '2025-02-10')]);
    const view = render(<PeriodComparisonView comparison={data} />);
    const controls = screen.getByRole('group', { name: 'Visualization' });
    expect(within(controls).getAllByRole('button').map(button => button.textContent)).toEqual(['Bar chart', 'Table']);
    expect(within(controls).getByRole('button', { name: 'Table' }).getAttribute('aria-pressed')).toBe('true');
    expect(bar).not.toHaveBeenCalled();
    const summaryBefore = screen.getByText('Current net spending').parentElement!.textContent;
    const table = screen.getByRole('region', { name: 'Category comparison table' });
    const tableAmounts = Array.from(table.querySelectorAll('tbody tr, tfoot tr')).map(tr => ({
      label: tr.querySelector('th')!.textContent,
      values: Array.from(tr.querySelectorAll('td')).slice(0, 2).map(td => td.textContent),
    }));
    fireEvent.click(within(controls).getByRole('button', { name: 'Bar chart' }));
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByLabelText('Comparison periods').textContent).toContain('Previous · Feb 2025');
    expect(screen.getByLabelText('Comparison periods').textContent).toContain('Current · Mar 2025');
    const props = bar.mock.lastCall![0];
    expect(props.data.labels).toEqual(['Groceries', 'Dining', 'Shopping', 'Cashback deduction']);
    expect(props.data.datasets[0].data).toEqual([0, 400, 0, -20]);
    expect(props.data.datasets[1].data).toEqual([800, 0, -60, -50]);
    for (const dataset of props.data.datasets) {
      expect(dataset.barThickness).toBe(18);
      expect(dataset.barPercentage).toBe(1);
      expect(dataset.borderRadius).toBe(0);
    }
    expect(screen.getByRole('region', { name: 'Category comparison chart' }).parentElement!.className).toContain('md:h-[36rem]');
    props.data.labels.forEach((label: string, index: number) => {
      expect(tableAmounts.find(row => row.label === label)?.values).toEqual([
        formatCurrency(props.data.datasets[0].data[index], currency),
        formatCurrency(props.data.datasets[1].data[index], currency),
      ]);
    });
    expect(props.data.datasets[0].data.reduce((sum: number, n: number) => sum + n, 0)).toBe(data.previousData.total);
    expect(props.data.datasets[1].data.reduce((sum: number, n: number) => sum + n, 0)).toBe(data.currentData.total);
    expect(props.options.scales.x.beginAtZero).toBe(true);
    expect(props.options.animation).toBe(false);
    expect(props.options.indexAxis).toBe('x');
    for (const axis of ['x', 'y']) {
      expect(props.options.scales[axis].grid.color({})).toBe('#44403c');
      expect(props.options.scales[axis].grid.color({ tick: { value: 0 } })).toBe('#a8a29e');
    }
    expect(props.options.scales.y.type).toBe('linear');
    expect(props.options.scales.x.ticks.callback.call({ getLabelForValue: () => 'Cashback deduction' }, 3)).toEqual(['Cashback', 'deduction']);
    expect(screen.getByText('Current net spending').parentElement!.textContent).toBe(summaryBefore);
    view.rerender(<PeriodComparisonView comparison={computePeriodComparison([row(90, 'purchase', 'education', '2025-06-10')], 3, new Date(2025, 5, 30))} />);
    expect(bar.mock.lastCall![0].data.labels).toEqual(['Education']);
    expect(screen.getByLabelText('Comparison periods').textContent).toContain('Current · Apr 2025 - Jun 2025');
    fireEvent.click(within(controls).getByRole('button', { name: 'Table' }));
    expect(screen.queryByLabelText('Comparison test chart')).toBeNull();
    expect(screen.getByRole('rowheader', { name: 'Education' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Category comparison' }).parentElement!.className).not.toContain('md:h-[36rem]');
  });

  it('uses horizontal bars and bounded labels on narrow screens and releases the media listener', () => {
    const addEventListener = vi.fn();
    const removeEventListener = vi.fn();
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener, removeEventListener })));
    const view = render(<PeriodComparisonView comparison={comparison([row(50, 'rewards', 'cashback')])} />);
    fireEvent.click(screen.getByRole('button', { name: 'Bar chart' }));
    const props = bar.mock.lastCall![0];
    expect(props.options.indexAxis).toBe('y');
    expect(props.options.scales.x.type).toBe('linear');
    const scale = { width: 150, chart: { width: 230 }, getLabelForValue: () => 'Cashback deduction',
      ctx: { measureText: (text: string) => ({ width: text.length * 8 }) } };
    props.options.scales.y.afterFit(scale);
    expect(scale.width).toBe(80.5);
    const tick = props.options.scales.y.ticks.callback.call(scale, 3);
    expect(tick.endsWith('…')).toBe(true);
    expect(tick.length * 8).toBeLessThanOrEqual(64.5);
    view.unmount();
    expect(removeEventListener).toHaveBeenCalledWith('change', addEventListener.mock.calls[0][1]);
  });

  it('retains cashback-only and zero net categories in the chart, but does not invent empty activity', () => {
    const view = render(<PeriodComparisonView comparison={comparison([row(50, 'rewards', 'cashback')])} />);
    fireEvent.click(screen.getByRole('button', { name: 'Bar chart' }));
    expect(bar.mock.lastCall![0].data.labels).toEqual(['Cashback deduction']);
    expect(bar.mock.lastCall![0].data.datasets[1].data).toEqual([-50]);
    expect(bar.mock.lastCall![0].data.datasets[0].data).toEqual([null]);
    view.rerender(<PeriodComparisonView comparison={comparison([row(100), row(100, 'refund')])} />);
    expect(bar.mock.lastCall![0].data.labels).toEqual(['Groceries']);
    expect(bar.mock.lastCall![0].data.datasets[1].data).toEqual([0]);
    view.rerender(<PeriodComparisonView comparison={comparison([])} />);
    expect(screen.queryByLabelText('Comparison test chart')).toBeNull();
    expect(screen.getByText('No spending recorded in either period.')).toBeTruthy();
  });
});

describe('billed currency comparisons', () => {
  const INR = currency;
  const USD = { code: 'USD', symbol: '$', name: 'US Dollar' };
  const row = (amount: number, currency = INR, category = 'groceries', subtype = 'purchase', date = '2025-11-15') =>
  makeTransaction({ amount, currency, localCurrency: currency.code, category: makeCategory(category), transactionSubType: subtype,
    type: ['refund', 'rewards', 'debt'].includes(subtype) ? 'credit' : 'debit', sourceType: SourceType.CreditCard, date })
    .cloneWith({ cardIssuer: 'Example', cardLastFour: '1234' });

  it('keeps independently usable period totals but blocks cross-currency differences and percentages', async () => {
    const comparison = computePeriodComparison([row(100, USD, 'groceries', 'purchase', '2025-10-15'), row(200)], 1, new Date(2025, 10, 15), INR);
    expect(comparison.change).toBeNull();
    render(<PeriodComparisonView comparison={comparison} />);
    expect(screen.getByText('Previous net spending').parentElement!.textContent).toContain('$100');
    expect(screen.getByText('Current net spending').parentElement!.textContent).toContain('₹200');
    expect(screen.getAllByText('N/A').length).toBeGreaterThan(1);
    expect(screen.queryByText('+100.0%')).toBeNull();
    fireEvent.focus(screen.getAllByRole('button', { name: 'Percentage change unavailable' })[0]);
    expect((await screen.findByRole('tooltip')).textContent).toContain('different billed currencies');
    fireEvent.blur(screen.getAllByRole('button', { name: 'Percentage change unavailable' })[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Bar chart' }));
    expect(bar).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toContain('combined comparison chart');
  });

  it('keeps the billed currency and leaves an absent period empty', () => {
    const comparison = computePeriodComparison([row(100, USD)], 1, new Date(2025, 10, 15), INR);
    render(<PeriodComparisonView comparison={comparison} />);
    const category = screen.getByRole('rowheader', { name: 'Groceries' }).parentElement!;
    expect(category.textContent).not.toContain('$0');
    expect(category.textContent).toContain('$100');
    expect(category.textContent).toContain('No spending recorded');
    expect(category.textContent).not.toContain('₹');
  });

  it('preserves same-currency category comparisons inside a blocked mixed overall total', () => {
    const transactions = [row(100, USD), row(200, INR, 'dining'),
      row(50, USD, 'groceries', 'purchase', '2025-10-15'), row(100, INR, 'dining', 'purchase', '2025-10-15')];
    const comparison = computePeriodComparison(transactions, 1, new Date(2025, 10, 15), INR);
    expect(Number.isNaN(comparison.currentData.total)).toBe(true);
    render(<PeriodComparisonView comparison={comparison} />);
    const grocery = screen.getByRole('rowheader', { name: 'Groceries' }).parentElement!;
    expect(grocery.textContent).toContain('$50');
    expect(grocery.textContent).toContain('$100');
    expect(grocery.textContent).toContain('+100.0%');
    expect(grocery.textContent).not.toContain('Not available');
  });

  it('a direct comparison chart cannot bypass currency validation', () => {
    const comparison = computePeriodComparison([row(100), row(200, USD)], 1, new Date(2025, 10, 15), INR);
    render(<CategoryComparisonChart comparison={comparison} currency={INR} />);
    expect(bar).not.toHaveBeenCalled();
  });

});
