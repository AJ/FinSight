"use client";

import { Fragment, useMemo } from 'react';
import { Bar } from 'react-chartjs-2';
import { Chart as ChartJS, CategoryScale, LinearScale, BarElement, Tooltip, type ChartOptions } from 'chart.js';
import type { Currency, Transaction } from '@/types';
import type { MonetaryInputReadiness } from '@/lib/analytics';
import type { GroupedSpending } from '@/lib/creditCard/dimensionalAnalysis';
import { getSpendingGroupColor } from '@/lib/creditCard/dimensionalAnalysis';
import { prepareOriginalCurrencyBreakdown, type OriginalCurrencyGroup } from '@/lib/creditCard/originalCurrencyBreakdown';
import { formatCurrency } from '@/lib/currencyFormatter';
import { formatCheckedMoney, resolvedMoneyCurrency } from '@/lib/analytics/monetaryPresentation';
import { MonetaryNotice } from '@/components/shared/MonetaryNotice';

ChartJS.register(CategoryScale, LinearScale, BarElement, Tooltip);
const COLORS: Record<string, string> = { USD: '#3b82f6', EUR: '#f59e0b', GBP: '#8b5cf6',
  JPY: '#ec4899', SGD: '#10b981', AUD: '#06b6d4', CAD: '#ef4444', CHF: '#84cc16', AED: '#f97316', __unknown: '#a8a29e' };
const colorOf = (group: OriginalCurrencyGroup) => COLORS[group.key] ?? getSpendingGroupColor(`original:${group.key}`);
const labelOf = (group: OriginalCurrencyGroup) => group.currency?.code ?? 'Unknown currency';

function originalText(group: OriginalCurrencyGroup) {
  return group.currency && group.original.value !== null
    ? formatCurrency(group.original.value, group.currency) : 'Not available';
}
function coverageText(group: OriginalCurrencyGroup) {
  const missing = group.original.missingIds.length;
  if (!group.currency) return 'Original currency not recorded or unrecognized';
  return missing ? `${group.original.knownCount ? 'Known subtotal · ' : ''}${missing} of ${group.transactionCount} original amounts missing or invalid` : '';
}

type Prepared = ReturnType<typeof prepareOriginalCurrencyBreakdown>;
interface CountryProps {
  transactions: Transaction[];
  domestic?: GroupedSpending;
  domesticReadiness: MonetaryInputReadiness;
  readiness: MonetaryInputReadiness;
  base: Currency;
  view: 'bar' | 'table';
}

function CountryChart({ data, domestic, currency }: { data: Prepared; domestic?: GroupedSpending; currency: Currency }) {
  const segments = [{ label: 'Domestic', amount: domestic?.amount ?? 0, color: '#78716c', original: null },
    ...data.groups.map(group => ({ label: labelOf(group), amount: group.billedAmount ?? 0,
      color: colorOf(group), original: group }))];
  const chartData = { labels: ['Domestic', 'International'], datasets: segments.map((segment, index) => ({
    label: segment.label, data: index === 0 ? [segment.amount, 0] : [0, segment.amount],
    backgroundColor: segment.color, borderColor: segment.color, borderWidth: 0,
    borderRadius: 0, borderSkipped: false as const, maxBarThickness: 28, stack: 'spending',
  })) };
  const options: ChartOptions<'bar'> = {
    indexAxis: 'y', responsive: true, maintainAspectRatio: false, animation: false, color: '#a8a29e',
    interaction: { mode: 'nearest', intersect: true },
    plugins: { legend: { display: false }, tooltip: { callbacks: {
      title: items => segments[items[0]?.datasetIndex]?.label ?? '',
      label: context => {
        const segment = segments[context.datasetIndex];
        if (!segment) return '';
        return [`Net billed: ${formatCurrency(segment.amount, currency)}`,
          ...(segment.original ? [`Net original: ${originalText(segment.original)}`,
            ...(coverageText(segment.original) ? [coverageText(segment.original)] : []),
            `Transactions: ${segment.original.transactionCount}`] : [`Transactions: ${domestic?.transactionCount ?? 0}`])];
      },
    } } },
    scales: {
      x: { type: 'linear', stacked: true, beginAtZero: true,
        grid: { color: context => context.tick.value === 0 ? '#a8a29e' : '#44403c' },
        ticks: { callback: value => formatCurrency(Number(value), currency), font: { size: 14 } } },
      y: { type: 'category', stacked: true, grid: { display: false }, ticks: { font: { size: 14 } } },
    },
  };
  return <div role="region" aria-label="Domestic and international spending chart" tabIndex={0}
    className="h-full overflow-auto rounded focus-visible:outline-2 focus-visible:outline-ring">
    {data.groups.length > 0 && <ul aria-label="International currencies" className="flex flex-wrap gap-x-5 gap-y-2 pb-2 text-sm">
      {data.groups.map(group => <li key={group.key} className="inline-flex items-center gap-2">
        <span aria-hidden="true" className="size-3 rounded-sm" style={{ backgroundColor: colorOf(group) }} />{labelOf(group)}
      </li>)}
    </ul>}
    <div className="h-60"><Bar role="img" aria-label="Billed spending: domestic and international stacked by original currency; use Table for amounts" data={chartData} options={options} /></div>
    {data.groups.some(group => (group.billedAmount ?? 0) < 0) && <p className="text-sm text-muted-foreground">
      Refunds exceeded purchases for the currencies shown to the left of zero. These amounts reduce your total international spending.
    </p>}
  </div>;
}

function CountryTable({ data, domestic, domesticReadiness, base, readiness }: {
  data: Prepared; domestic?: GroupedSpending; readiness: MonetaryInputReadiness; domesticReadiness: MonetaryInputReadiness; base: Currency;
}) {
  const billed = (amount: number | null, state: MonetaryInputReadiness) => state.status === 'empty' && readiness.status !== 'ready'
    ? <span>No spending recorded</span> : <>
    <span className="whitespace-nowrap font-mono tabular-nums">{formatCheckedMoney(amount ?? NaN, state, resolvedMoneyCurrency(readiness, base))}</span>
    {state.status === 'ready' && state.currency.code !== base.code && <span className="ml-2 text-muted-foreground">{state.currency.code}</span>}
    <MonetaryNotice readiness={state} />
  </>;
  return <div role="region" aria-label="Spending analysis table" tabIndex={0}
    className="h-full overflow-auto rounded-lg border focus-visible:outline-2 focus-visible:outline-ring">
    <table className="w-full min-w-[580px] text-sm">
      <caption className="sr-only">Domestic and international billed spending; original currency sub-rows are included in the International total, not additional spending.</caption>
      <thead className="sticky top-0 bg-card"><tr>
        {['Group', 'Net billed spending', 'Net original amount', 'Transactions'].map((label, index) =>
          <th key={label} scope="col" className={`border-b px-4 py-3 ${index ? 'text-right' : 'text-left'}`}>{label}</th>)}
      </tr></thead>
      <tbody>
        <tr className="border-b"><th scope="row" className="px-4 py-3 text-left font-medium">Domestic</th>
          <td className="px-4 py-3 text-right">{billed(domestic?.amount ?? 0, domesticReadiness)}</td>
          <td className="px-4 py-3 text-right text-muted-foreground">—<span className="sr-only">Not applicable</span></td>
          <td className="px-4 py-3 text-right font-mono tabular-nums">{domestic?.transactionCount ?? 0}</td></tr>
        <tr className="border-b bg-muted/20"><th scope="row" className="px-4 py-3 text-left font-medium">International</th>
          <td className="px-4 py-3 text-right">{billed(data.billedAmount, data.billedReadiness)}</td>
          <td className="px-4 py-3 text-right text-muted-foreground">—<span className="sr-only">Original currencies are not combined</span></td>
          <td className="px-4 py-3 text-right font-mono tabular-nums">{data.transactionCount}</td></tr>
        {data.groups.map(group => <Fragment key={group.key}><tr className="border-b text-[0.8em] [&_p]:text-[1em] last:border-0">
          <th scope="row" className="py-3 pl-8 pr-4 text-left font-normal"><span className="inline-flex items-center gap-2">
            <span aria-hidden="true" className="size-2.5 rounded-sm" style={{ backgroundColor: colorOf(group) }} />{labelOf(group)}
          </span><span className="sr-only"> · Included in International</span></th>
          <td className="px-4 py-3 text-right align-top">{billed(group.billedAmount, group.billedReadiness)}</td>
          <td className="px-4 py-3 text-right align-top"><span className="whitespace-nowrap font-mono tabular-nums">{originalText(group)}</span>
            {coverageText(group) && <p className="mt-1 max-w-64 text-sm text-muted-foreground">{coverageText(group)}</p>}</td>
          <td className="px-4 py-3 text-right align-top font-mono tabular-nums">{group.transactionCount}</td>
        </tr></Fragment>)}
      </tbody>
    </table>
  </div>;
}

/** Inline drilldown only; the shared helper owns currency coverage and signed amounts. */
export function CountrySpendingBreakdown({ transactions, domestic, domesticReadiness, readiness, base, view }: CountryProps) {
  const data = useMemo(() => prepareOriginalCurrencyBreakdown(transactions, base), [transactions, base]);
  if (!data.transactionCount && !domestic?.transactionCount) return <div className="flex h-full items-center justify-center text-muted-foreground">No grouped spending in this period</div>;
  if (view === 'table') return <CountryTable data={data} domestic={domestic} domesticReadiness={domesticReadiness} base={base} readiness={readiness} />;
  if (readiness.status === 'blocked') return <MonetaryNotice readiness={readiness} />;
  return <CountryChart data={data} domestic={domestic} currency={resolvedMoneyCurrency(readiness, base)} />;
}
