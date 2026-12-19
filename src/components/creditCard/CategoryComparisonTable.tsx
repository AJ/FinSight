"use client";

import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, Info } from 'lucide-react';
import type { Currency } from '@/types';
import { formatCurrency } from '@/lib/currencyFormatter';
import { getCategoryDisplay } from '@/components/transactions/CategoryBadge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { spendingChange, type PeriodData } from './periodComparison';
import { cn } from '@/lib/utils';
import { comparableMoney, comparisonMoneyCurrency, formatCheckedMoney } from '@/lib/analytics/monetaryPresentation';
import { MonetaryNotice } from '@/components/shared/MonetaryNotice';
import type { MonetaryInputReadiness } from '@/lib/analytics';

export function comparisonReason(current: PeriodData, previous: PeriodData, now = current.money, before = previous.money) {
  if (!previous.rows.length && !current.rows.length) return 'No spending recorded in either period.';
  if (!previous.rows.length || !current.rows.length) {
    return `No spending was recorded in the ${previous.rows.length ? 'current' : 'previous'} period, so the two periods cannot be compared.`;
  }
  if (now.status === 'blocked' || before.status === 'blocked') {
    return 'The amounts or billed currencies cannot be combined. Check the recorded transactions.';
  }
  if (!comparableMoney(now, before)) return 'The two periods use different billed currencies. FinSight does not convert currencies for this comparison.';
  return null;
}

export function PercentageChange({ previous, percent, reason }: { previous: number; percent: number | null; reason?: string | null }) {
  const label = percent === null ? 'N/A' : `${percent > 0 ? '+' : ''}${percent.toFixed(1)}%`;
  if (percent !== null && previous > 0) return <span>{label}</span>;
  return <Tooltip>
    <TooltipTrigger asChild>
      <button type="button" aria-label={percent === null ? 'Percentage change unavailable' : `${label} change from a negative baseline`} className="inline-flex min-h-11 min-w-11 items-center justify-center gap-1 rounded focus-visible:outline-2 focus-visible:outline-ring">
        {label}<Info aria-hidden="true" className="size-4 text-muted-foreground" />
      </button>
    </TooltipTrigger>
    <TooltipContent>{reason ?? (previous < 0
      ? 'Percentage change uses the absolute previous amount: (current − previous) ÷ |previous| × 100. It measures movement in net spending, not growth in purchases.'
      : 'Net spending in the previous period was zero. A percentage change cannot be calculated.')}</TooltipContent>
  </Tooltip>;
}

type SortColumn = 'category' | 'previous' | 'current' | 'amount' | 'percent';
const columns: { key: SortColumn; label: string }[] = [
  { key: 'category', label: 'Category' }, { key: 'previous', label: 'Previous' },
  { key: 'current', label: 'Current' }, { key: 'amount', label: 'Monetary change' },
  { key: 'percent', label: 'Change %' },
];

function compareRow(current: PeriodData, previous: PeriodData, currency: Currency, id?: string) {
  const value = (period: PeriodData) => id === undefined ? -period.cashback : period.byCategory.get(id) ?? 0;
  const money = (period: PeriodData): MonetaryInputReadiness => id === undefined
    ? period.cashbackMoney : period.categoryMoney.get(id) ?? { status: 'empty' };
  const currentMoney = money(current), previousMoney = money(previous);
  const units = comparisonMoneyCurrency(currentMoney, previousMoney, currency);
  const reason = comparisonReason(current, previous, currentMoney, previousMoney);
  const change = reason ? null : spendingChange(value(current), value(previous), units);
  const zeroReason = previousMoney.status === 'empty'
    ? id === undefined ? 'No cashback was recorded in the previous period. A percentage change cannot be calculated.'
      : 'No spending was recorded in this category during the previous period. A percentage change cannot be calculated.'
    : null;
  return { current: current.rows.length ? value(current) : null, previous: previous.rows.length ? value(previous) : null,
    currentMoney, previousMoney, units, amount: change?.amount ?? null, percent: change?.percent ?? null,
    reason: reason ?? zeroReason };
}

function AmountCells({ row }: { row: ReturnType<typeof compareRow> }) {
  const { current, previous, units, currentMoney, previousMoney, amount: change, percent, reason } = row;
  return <>
    <td className="px-4 py-2 text-right tabular-nums"><span className="font-mono whitespace-nowrap">{previous === null ? 'No spending recorded' : formatCheckedMoney(previous, previousMoney, units)}</span><MonetaryNotice readiness={previousMoney} /></td>
    <td className="px-4 py-2 text-right tabular-nums"><span className="font-mono whitespace-nowrap">{current === null ? 'No spending recorded' : formatCheckedMoney(current, currentMoney, units)}</span><MonetaryNotice readiness={currentMoney} /></td>
    <td className="px-4 py-2 text-right font-mono tabular-nums whitespace-nowrap">{change !== null ? <>{change > 0 ? '+' : ''}{formatCurrency(change, units)}</> : 'N/A'}</td>
    <td className="px-4 py-2 text-right font-mono tabular-nums whitespace-nowrap"><PercentageChange previous={previous ?? 0} percent={percent} reason={reason} /></td>
  </>;
}

export function CategoryComparisonTable({ current, previous, currency, className }: { current: PeriodData; previous: PeriodData; currency: Currency; className?: string }) {
  const [sort, setSort] = useState<{ column: SortColumn; ascending: boolean }>({ column: 'current', ascending: false });
  const categories = useMemo(() => Array.from(new Set([...current.byCategory.keys(), ...previous.byCategory.keys()])).map(id => {
    return { id, category: getCategoryDisplay(id).name, ...compareRow(current, previous, currency, id) };
  }), [current, previous, currency]);
  const rows = [...categories].sort((a, b) => {
    if (sort.column !== 'category' && sort.column !== 'percent') {
      const aState = sort.column === 'previous' ? a.previousMoney : a.currentMoney;
      const bState = sort.column === 'previous' ? b.previousMoney : b.currentMoney;
      if (aState.status === 'blocked' || bState.status === 'blocked') return aState.status === bState.status ? a.id.localeCompare(b.id) : aState.status === 'blocked' ? 1 : -1;
      const aOther = sort.column === 'previous' ? a.currentMoney : a.previousMoney;
      const bOther = sort.column === 'previous' ? b.currentMoney : b.previousMoney;
      const units = comparisonMoneyCurrency(aState, aOther, currency).code.localeCompare(comparisonMoneyCurrency(bState, bOther, currency).code);
      if (units) return units;
    }
    const left = a[sort.column];
    const right = b[sort.column];
    // Undefined percentages stay last in either direction.
    if (left === null || right === null) return left === right ? a.id.localeCompare(b.id) : left === null ? 1 : -1;
    const order = typeof left === 'string' && typeof right === 'string' ? left.localeCompare(right) : Number(left) - Number(right);
    return (sort.ascending ? order : -order) || a.id.localeCompare(b.id);
  });
  const sortLabel = columns.find(column => column.key === sort.column)!.label;
  const differentUnits = new Set(rows.flatMap(row => [row.currentMoney, row.previousMoney]
    .flatMap(state => state.status === 'ready' ? [state.currency.code] : []))).size > 1;
  return <section className={cn("flex min-w-0 flex-col gap-2", className)} aria-label="Category comparison">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h3 className="text-sm font-medium">Category Comparison</h3>
      <p className="text-sm text-muted-foreground">Sorted by {sortLabel.toLowerCase()}, {sort.ascending ? 'ascending' : 'descending'}{differentUnits && sort.column !== 'category' && sort.column !== 'percent' ? ' · Within each billed currency' : ''}</p>
    </div>
    <div className="min-h-0 max-h-96 overflow-auto rounded-md border" tabIndex={0} role="region" aria-label="Category comparison table">
      <table className="relative w-full min-w-[640px] text-sm">
        <caption className="sr-only">Net category spending in the previous and current calendar periods. Cashback is a separate deduction.</caption>
        <thead className="sticky top-0 z-10 bg-card">
          <tr>{columns.map(column => {
            const active = column.key === sort.column;
            const Icon = active ? sort.ascending ? ArrowUp : ArrowDown : ArrowUpDown;
            const label = column.key === 'amount' ? comparableMoney(current.money, previous.money)
              ? `Change ${comparisonMoneyCurrency(current.money, previous.money, currency).symbol}` : 'Monetary change' : column.label;
            return <th key={column.key} scope="col" aria-sort={active ? sort.ascending ? 'ascending' : 'descending' : 'none'} className={`border-b px-4 ${column.key === 'category' ? 'text-left' : 'text-right'}`}>
              <button type="button" className={`inline-flex min-h-11 items-center gap-2 whitespace-nowrap rounded focus-visible:outline-2 focus-visible:outline-ring ${column.key === 'category' ? '' : 'justify-end'}`}
                onClick={() => setSort({ column: column.key, ascending: active ? !sort.ascending : column.key === 'category' })}>
                {label}<Icon aria-hidden="true" className="size-3.5" />
              </button>
            </th>;
          })}</tr>
        </thead>
        <tbody>{rows.map(row => <tr key={row.id} className="border-b last:border-0 hover:bg-muted/30">
          <th scope="row" className="px-4 py-2 text-left font-normal">{row.category}</th>
          <AmountCells row={row} />
        </tr>)}</tbody>
        {(current.cashbackMoney.status !== 'empty' || previous.cashbackMoney.status !== 'empty') && <tfoot className="border-t bg-muted/20">
          <tr><th scope="row" className="px-4 py-2 text-left font-normal">Cashback deduction</th>
            <AmountCells row={compareRow(current, previous, currency)} />
          </tr>
        </tfoot>}
      </table>
      {!current.rows.length && !previous.rows.length && <p className="p-4 text-center text-sm text-muted-foreground">No spending recorded in either period.</p>}
    </div>
  </section>;
}
