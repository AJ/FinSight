import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DimensionalAnalysisView } from '@/components/creditCard/DimensionalAnalysisView';
import { SpendingPeriodControls, useSpendingPeriod } from '@/components/creditCard/SpendingPeriodControls';
import { getCurrencyByCode } from '@/lib/parsers/currencyDetector';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { makeCategory, makeTransaction } from '@tests/unit/factories';
import { SourceType, type Transaction } from '@/types';
import { formatCurrency } from '@/lib/currencyFormatter';

import { installChartCanvas } from './chartCanvas';
const bar = installChartCanvas();
const base = getCurrencyByCode('INR')!;
function row(amount = 850, originalAmount?: number, currency = 'USD', date = '2025-12-01', refund = false) {
  return makeTransaction({ date, amount, originalAmount, originalCurrency: currency,
    isInternationalTransaction: true, currency: base, localCurrency: 'INR',
    type: refund ? 'credit' : 'debit', sourceType: SourceType.CreditCard,
    transactionSubType: refund ? 'refund' : 'purchase', category: makeCategory('other') });
}
beforeEach(() => {
  useSettingsStore.setState({ currency: base });
  Element.prototype.scrollIntoView ??= vi.fn();
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.releasePointerCapture ??= () => {};
});
afterEach(cleanup);
async function selectCountry() {
  const user = userEvent.setup();
  await user.click(screen.getByRole('combobox', { name: 'Group by' }));
  await user.click(screen.getByRole('option', { name: 'Domestic / International' }));
  return user;
}
function PeriodHarness({ rows }: { rows: Transaction[] }) {
  const period = useSpendingPeriod(rows);
  return <><SpendingPeriodControls period={period} />
    <DimensionalAnalysisView transactions={period.transactions} periodLabel={period.periodLabel} /></>;
}

describe('inline original-currency spending breakdown', () => {
  it.each([true, false])('uses the recorded USD billing currency for the empty side (international %s)', async international => {
    const transaction = row(125, 100, 'EUR').cloneWith({ isInternational: international, localCurrency: getCurrencyByCode('USD')! });
    render(<DimensionalAnalysisView transactions={[transaction]} periodLabel="Dec 2025" />);
    const user = await selectCountry();
    await user.click(screen.getByRole('button', { name: 'Table' }));
    const empty = screen.getByRole('rowheader', { name: international ? 'Domestic' : 'International' }).parentElement!;
    expect(empty.textContent).toContain('$0');
    expect(empty.textContent).not.toContain('₹');
  });

  it('stacks billed amounts into one International bar and includes original amounts only in segment tooltips', async () => {
    render(<DimensionalAnalysisView transactions={[row(500).cloneWith({ isInternational: false }),
      row(850, 10), row(170, 2, 'USD', '2025-12-01', true), row(900, 9, 'EUR')]}
      periodLabel="Dec 2025" />);
    await selectCountry();
    const props = bar.mock.lastCall![0];
    expect(props.data.labels).toEqual(['Domestic', 'International']);
    expect(props.data.datasets.map((d: { label: string; data: number[] }) => [d.label, d.data]))
      .toEqual([['Domestic', [500, 0]], ['EUR', [0, 900]], ['USD', [0, 680]]]);
    expect(props.options.scales.x.stacked).toBe(true);
    expect(props.options.scales.y.stacked).toBe(true);
    expect(props.data.datasets.every((d: { borderWidth: number; borderRadius: number }) => d.borderWidth === 0 && d.borderRadius === 0)).toBe(true);
    expect(props.options.plugins.tooltip.callbacks.label({ datasetIndex: 2 })).toEqual(['Net billed: ₹680', 'Net original: $8', 'Transactions: 2']);
    expect(screen.queryByRole('button', { name: 'Original currency amounts' })).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByLabelText('Analysis reconciliation').textContent).toContain('Net card spending₹2,080');
  });
  it('shows currency sub-rows under International with original known subtotals and unchanged reconciliation', async () => {
    render(<DimensionalAnalysisView transactions={[row(500).cloneWith({ isInternational: false }),
      row(850, 10), row(170), row(900, 9, 'EUR')]} periodLabel="Dec 2025" />);
    const user = await selectCountry();
    await user.click(screen.getByRole('button', { name: 'Table' }));
    expect(screen.getAllByRole('columnheader').map(h => h.textContent))
      .toEqual(['Group', 'Net billed spending', 'Net original amount', 'Transactions']);
    expect(screen.getAllByRole('rowheader').map(h => h.textContent)).toEqual([
      'Domestic', 'International', 'EUR · Included in International', 'USD · Included in International']);
    const intl = screen.getByRole('rowheader', { name: 'International' }).parentElement!;
    expect(intl.textContent).toContain('₹1,920');
    const usd = screen.getByRole('rowheader', { name: /^USD/ });
    expect(usd.classList.contains('pl-8')).toBe(true);
    expect(usd.parentElement!.classList.contains('text-[0.8em]')).toBe(true);
    expect(usd.parentElement!.classList.contains('[&_p]:text-[1em]')).toBe(true);
    expect(intl.classList.contains('text-[0.8em]')).toBe(false);
    expect(screen.getByRole('rowheader', { name: 'Domestic' }).parentElement!.classList.contains('text-[0.8em]')).toBe(false);
    expect(usd.parentElement!.textContent).toContain('$10');
    expect(usd.parentElement!.textContent).toContain('Known subtotal');
    expect(usd.parentElement!.textContent).toContain('₹1,020');
    expect(screen.getByLabelText('Analysis reconciliation').textContent).toContain('Net card spending₹2,420');
  });
  it('uses signed stacks for refund-only currencies, zero for cancellations and stable currency colors', async () => {
    const rows = [row(100, 1), row(100, 1, 'USD', '2025-12-01', true), row(300, 3, 'EUR', '2025-12-01', true)];
    const view = render(<DimensionalAnalysisView transactions={rows} periodLabel="Dec 2025" />);
    await selectCountry();
    const props = bar.mock.lastCall![0];
    expect(props.data.datasets.find((d: { label: string }) => d.label === 'EUR').data).toEqual([0, -300]);
    expect(props.data.datasets.find((d: { label: string }) => d.label === 'USD').data).toEqual([0, 0]);
    expect(screen.getByText(/Refunds exceeded purchases for the currencies shown to the left of zero/)).toBeTruthy();
    const usdColor = props.data.datasets.find((d: { label: string }) => d.label === 'USD').backgroundColor;
    view.rerender(<DimensionalAnalysisView transactions={[row(200, 2)]} periodLabel="Nov 2025" />);
    expect(bar.mock.lastCall![0].data.datasets.find((d: { label: string }) => d.label === 'USD').backgroundColor).toBe(usdColor);
  });
  it('blocks mixed billed stacks but retains independently usable original and billed sub-rows', async () => {
    render(<DimensionalAnalysisView transactions={[row(100, 1), row(20, 2, 'EUR').cloneWith({ localCurrency: getCurrencyByCode('USD') })]}
      periodLabel="Dec 2025" />);
    const user = await selectCountry();
    expect(bar).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Table' }));
    expect(screen.getByRole('rowheader', { name: 'International' }).parentElement!.textContent).toContain('Not available');
    expect(screen.getByRole('rowheader', { name: /^EUR/ }).parentElement!.textContent).toContain(formatCurrency(2, getCurrencyByCode('EUR')!));
    expect(screen.getByRole('rowheader', { name: /^EUR/ }).parentElement!.textContent).toContain('$20');
    expect(screen.getByRole('rowheader', { name: /^USD/ }).parentElement!.textContent).toContain('₹100');
    expect(screen.getByRole('rowheader', { name: 'Domestic' }).parentElement!.textContent).toContain('No spending recorded');
    expect(screen.queryByText('₹120')).toBeNull();
  });
  it('retains unknown currency rows and entirely missing original amounts', async () => {
    render(<DimensionalAnalysisView transactions={[row(100), row(200, 3).cloneWith({ originalCurrency: undefined })]} periodLabel="Dec 2025" />);
    const user = await selectCountry();
    const props = bar.mock.lastCall![0];
    expect(props.options.plugins.tooltip.callbacks.label({ datasetIndex: 1 }).join(' ')).toContain('Net original: Not available');
    await user.click(screen.getByRole('button', { name: 'Table' }));
    expect(screen.getByRole('rowheader', { name: /^USD/ }).parentElement!.textContent).toContain('Not available');
    expect(screen.getByRole('rowheader', { name: /^Unknown currency/ }).parentElement!.textContent).toContain('₹200');
  });
  it('inherits the actual period controls in both views without a popup or extra action', async () => {
    render(<PeriodHarness rows={[row(100, 10, 'USD', '2025-10-10'), row(200, 20)]} />);
    const user = await selectCountry();
    expect(bar.mock.lastCall![0].data.datasets[1].data).toEqual([0, 300]);
    await user.click(screen.getByRole('button', { name: 'Table' }));
    expect(screen.getByRole('rowheader', { name: /^USD/ }).parentElement!.textContent).toContain('$30');
    await user.click(screen.getByRole('combobox', { name: 'Period length' }));
    await user.click(screen.getByRole('option', { name: '1 month' }));
    expect(screen.getByRole('rowheader', { name: /^USD/ }).parentElement!.textContent).toContain('$20');
    expect(screen.getByRole('rowheader', { name: 'International' }).parentElement!.textContent).toContain('₹200');
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Bar chart' }));
    expect(bar.mock.lastCall![0].data.datasets[1].data).toEqual([0, 200]);
  });
});
