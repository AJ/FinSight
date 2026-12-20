"use client";

import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';
import type { Currency } from '@/types';
import type { GroupedSpending } from '@/lib/creditCard/dimensionalAnalysis';
import { cn } from '@/lib/utils';
import type { MonetaryInputReadiness } from '@/lib/analytics';
import { formatCheckedMoney } from '@/lib/analytics/monetaryPresentation';
import { MonetaryNotice } from '@/components/shared/MonetaryNotice';

const columns = [
  { key: 'label', label: 'Group' },
  { key: 'amount', label: 'Net spending' },
  { key: 'transactionCount', label: 'Transactions' },
] as const;
type SortKey = typeof columns[number]['key'];

export function SpendingAnalysisTable({ data, currency, moneyStates, className }: { data: GroupedSpending[]; currency: Currency; moneyStates: ReadonlyMap<string, MonetaryInputReadiness>; className?: string }) {
  const [sort, setSort] = useState<{ key: SortKey; ascending: boolean }>({ key: 'amount', ascending: false });
  const rows = useMemo(() => [...data].sort((a, b) => {
    if (sort.key === 'amount') {
      const aState = moneyStates.get(a.key), bState = moneyStates.get(b.key);
      const aBlocked = aState?.status === 'blocked', bBlocked = bState?.status === 'blocked';
      if (aBlocked || bBlocked) return aBlocked === bBlocked ? a.label.localeCompare(b.label) : aBlocked ? 1 : -1;
      const units = (aState?.status === 'ready' ? aState.currency.code : currency.code)
        .localeCompare(bState?.status === 'ready' ? bState.currency.code : currency.code);
      if (units) return units;
    }
    const left = a[sort.key], right = b[sort.key];
    const order = typeof left === 'string' && typeof right === 'string' ? left.localeCompare(right) : Number(left) - Number(right);
    return (sort.ascending ? order : -order) || a.label.localeCompare(b.label) || a.key.localeCompare(b.key);
  }), [data, sort, moneyStates, currency.code]);

  return <div role="region" aria-label="Spending analysis table" tabIndex={0} className={cn("max-h-96 overflow-auto rounded-lg border focus-visible:outline-2 focus-visible:outline-ring", className)}>
    {sort.key === 'amount' && new Set([...moneyStates.values()].flatMap(state => state.status === 'ready' ? [state.currency.code] : [])).size > 1 && <p className="p-3 text-sm text-muted-foreground">Amounts are sorted within each billed currency.</p>}
    <table className="relative w-full min-w-[420px] text-sm">
      <caption className="sr-only">Selected-period spending by group. Cashback is reconciled separately.</caption>
      <thead className="sticky top-0 bg-card">
        <tr>{columns.map(column => {
          const active = sort.key === column.key;
          const Icon = !active ? ArrowUpDown : sort.ascending ? ArrowUp : ArrowDown;
          return <th key={column.key} scope="col" aria-sort={active ? sort.ascending ? 'ascending' : 'descending' : 'none'} className={`border-b px-4 py-2 ${column.key === 'label' ? 'text-left' : 'text-right'}`}>
            <button type="button" className="inline-flex min-h-11 items-center gap-2 rounded focus-visible:outline-2 focus-visible:outline-ring" onClick={() => setSort({ key: column.key, ascending: active ? !sort.ascending : column.key === 'label' })}>
              {column.label}<Icon aria-hidden="true" className="size-3" />
            </button>
          </th>;
        })}</tr>
      </thead>
      <tbody>{rows.length ? rows.map(row => <tr key={row.key} className="border-b last:border-0">
        <th scope="row" className="px-4 py-3 text-left font-normal">{row.label}</th>
        <td className="px-4 py-3 text-right tabular-nums"><span className="whitespace-nowrap font-mono">{formatCheckedMoney(row.amount, moneyStates.get(row.key)!, currency)}</span>
          <MonetaryNotice readiness={moneyStates.get(row.key)!} /></td>
        <td className="px-4 py-3 text-right font-mono tabular-nums">{row.transactionCount}</td>
      </tr>) : <tr><td colSpan={3} className="px-4 py-12 text-center text-muted-foreground">No grouped spending in this period</td></tr>}</tbody>
    </table>
  </div>;
}
