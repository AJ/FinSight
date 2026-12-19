"use client";

import { Bar } from 'react-chartjs-2';
import { useEffect, useState } from 'react';
import { Chart as ChartJS, CategoryScale, LinearScale, BarElement, Tooltip, type ChartOptions } from 'chart.js';
import type { Currency } from '@/types';
import { formatCurrency } from '@/lib/currencyFormatter';
import { getCategoryDisplay } from '@/components/transactions/CategoryBadge';
import { formatPeriodLabel, type PeriodComparisonResult } from './periodComparison';
import { comparableMoney, comparisonMoneyCurrency } from '@/lib/analytics/monetaryPresentation';

ChartJS.register(CategoryScale, LinearScale, BarElement, Tooltip);

const PERIOD_COLORS = { previous: '#3b82f6', current: '#f97316' };

/** Presentation of the same saved-category amounts used by the comparison table. */
export function CategoryComparisonChart({ comparison, currency: suppliedCurrency }: { comparison: PeriodComparisonResult; currency: Currency }) {
  const [horizontal, setHorizontal] = useState(false);
  useEffect(() => {
    const query = window.matchMedia('(max-width: 767px)');
    const update = () => setHorizontal(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  const { currentData, previousData, currentPeriod, previousPeriod } = comparison;
  const currentMoney = currentData.money, previousMoney = previousData.money;
  if (!comparableMoney(currentMoney, previousMoney)) return <p role="status" className="text-sm text-muted-foreground">A comparison chart requires compatible billed currencies and valid amounts. No conversion applied.</p>;
  const currency = comparisonMoneyCurrency(currentMoney, previousMoney, suppliedCurrency);
  const categories = comparison.sortedCategories;
  const labels = categories.map(id => getCategoryDisplay(id).name);
  const previousAmounts = categories.map(id => previousData.byCategory.get(id) ?? 0);
  const currentAmounts = categories.map(id => currentData.byCategory.get(id) ?? 0);
  if (currentData.cashback > 0 || previousData.cashback > 0) {
    labels.push('Cashback deduction');
    previousAmounts.push(-previousData.cashback);
    currentAmounts.push(-currentData.cashback);
  }
  const previousLabel = `Previous · ${formatPeriodLabel(previousPeriod.start, previousPeriod.end)}`;
  const currentLabel = `Current · ${formatPeriodLabel(currentPeriod.start, currentPeriod.end)}`;
  const data = { labels, datasets: [
    { label: previousLabel, data: previousData.rows.length ? previousAmounts : previousAmounts.map(() => null), backgroundColor: PERIOD_COLORS.previous, barThickness: 18, barPercentage: 1, borderRadius: 0 },
    { label: currentLabel, data: currentData.rows.length ? currentAmounts : currentAmounts.map(() => null), backgroundColor: PERIOD_COLORS.current, barThickness: 18, barPercentage: 1, borderRadius: 0 },
  ] };
  const options: ChartOptions<'bar'> = {
    indexAxis: horizontal ? 'y' : 'x', responsive: true, maintainAspectRatio: false, animation: false,
    color: '#a8a29e',
    interaction: { mode: 'index', axis: horizontal ? 'y' : 'x', intersect: false },
    plugins: {
      // An HTML legend remains visible when the chart body scrolls and cannot hide a period.
      legend: { display: false },
      tooltip: { callbacks: { label: context => `${context.dataset.label}: ${formatCurrency(Number(context.raw), currency)}` } },
    },
    scales: {
      x: { type: horizontal ? 'linear' : 'category', beginAtZero: true,
        grid: { display: horizontal, color: context => context.tick?.value === 0 ? '#a8a29e' : '#44403c' },
        ticks: { font: { size: 14 }, autoSkip: false, maxRotation: 0, minRotation: 0,
          callback: horizontal ? value => formatCurrency(Number(value), currency) : function (value) {
            // Keep complete category names while avoiding steep, unreadable rotated labels.
            return this.getLabelForValue(Number(value)).split(' ');
          } } },
      y: { type: horizontal ? 'category' : 'linear', beginAtZero: true,
        grid: { display: !horizontal, color: context => context.tick?.value === 0 ? '#a8a29e' : '#44403c' },
        afterFit: horizontal ? scale => { scale.width = Math.min(scale.width, 200, Math.max(72, scale.chart.width * 0.35)); } : undefined,
        ticks: { font: { size: 14 }, autoSkip: !horizontal, maxTicksLimit: horizontal ? undefined : 5, callback: horizontal ? function (value) {
          const label = this.getLabelForValue(Number(value));
          const availableWidth = Math.min(200, Math.max(72, this.chart.width * 0.35)) - 16;
          if (this.ctx.measureText(label).width <= availableWidth) return label;
          let shortened = label;
          while (shortened.length > 0 && this.ctx.measureText(`${shortened}…`).width > availableWidth) shortened = shortened.slice(0, -1);
          return `${shortened}…`;
        } : value => formatCurrency(Number(value), currency) } },
    },
  };

  return <section aria-label="Category comparison chart" className="flex h-full min-w-0 flex-col gap-3">
    <h3 className="text-sm font-medium">Category Comparison</h3>
    <ul aria-label="Comparison periods" className="flex shrink-0 flex-wrap gap-x-6 gap-y-2 text-sm">
      <li className="flex items-center gap-2"><span aria-hidden="true" className="size-3 rounded-sm" style={{ backgroundColor: PERIOD_COLORS.previous }} />{previousLabel}{!previousData.rows.length && labels.length > 0 && ' · No spending recorded'}</li>
      <li className="flex items-center gap-2"><span aria-hidden="true" className="size-3 rounded-sm" style={{ backgroundColor: PERIOD_COLORS.current }} />{currentLabel}{!currentData.rows.length && labels.length > 0 && ' · No spending recorded'}</li>
    </ul>
    {labels.length === 0 ? <p className="flex flex-1 items-center justify-center text-sm text-muted-foreground">No spending recorded in either period.</p>
      : <div role="region" aria-label="Scrollable category comparison chart" tabIndex={0} className="min-h-0 flex-1 overflow-auto rounded focus-visible:outline-2 focus-visible:outline-ring">
        <div style={horizontal ? { height: Math.max(260, labels.length * 60 + 48) }
          : { height: '100%', minHeight: 260, minWidth: labels.length * 110 + 96 }}>
          <Bar key={horizontal ? 'horizontal' : 'vertical'} role="img" aria-label="Previous and current net spending by category; use Table for exact amounts and changes" data={data} options={options} />
        </div>
      </div>}
  </section>;
}
