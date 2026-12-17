"use client";

import { useMemo, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { CreditCard, ArrowUpDown, Info } from "lucide-react";
import { useCreditCardStore } from "@/lib/store/creditCardStore";
import { useTransactionStore } from "@/lib/store/transactionStore";
import { useSettingsStore } from "@/lib/store/settingsStore";
import { format } from "date-fns";
import { getCategoryDisplay } from "@/components/transactions/CategoryBadge";
import { useLocalCalendarDay } from '@/lib/useLocalCalendarDay';
import { formatUtilization, getUtilizationTextColor } from "@/lib/creditCard/creditCardClassification";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { describeDateEvidence } from '@/lib/statements/statementDates';
import { getComparisonMonths, computePeriodRanges, formatPeriodLabel } from './periodComparison';
import { monetaryRows, transactionMoney, SPENDING_ROLES, CATEGORY_SPENDING_ROLES, formatCheckedMoney } from '@/lib/analytics/monetaryPresentation';
import { SourceType } from '@/types';
import { cardIdentityOf } from './spendingAggregation';
import { MonetaryNotice } from '@/components/shared/MonetaryNotice';

type SortKey = "totalSpend" | "transactionCount" | "utilization";

/**
 * Card Comparison Table
 *
 * Side-by-side comparison of credit cards showing:
 * - Total spend per card
 * - Transaction count
 * - Utilization
 * - Category breakdown
 */
export function CardComparisonTable() {
  const transactions = useTransactionStore((state) => state.transactions);
  useLocalCalendarDay();
  const getCardComparison = useCreditCardStore((state) => state.getCardComparison);
  // Statement edits must rerender this table: the stable getter reads current store state.
  useCreditCardStore((state) => state.statements);
  const currency = useSettingsStore((state) => state.currency);

  const [sortKey, setSortKey] = useState<SortKey>("totalSpend");
  const [sortDesc, setSortDesc] = useState(true);
  const [periodMonths, setPeriodMonths] = useState('1');
  const [selectedMonth, setSelectedMonth] = useState('');
  const availableMonths = useMemo(() => getComparisonMonths(transactions), [transactions]);
  const endingMonth = availableMonths.find(month => format(month, 'yyyy-MM') === selectedMonth) ?? availableMonths[0];
  const period = useMemo(() => endingMonth ? computePeriodRanges(Number(periodMonths), endingMonth).current : null,
    [periodMonths, endingMonth]);

  const comparison = period ? getCardComparison(transactions, period.start, period.end) : [];
  const selected = period ? monetaryRows(transactions, SPENDING_ROLES, SourceType.CreditCard, period) : [];
  const cardRows = (key: string) => selected.filter(row => cardIdentityOf(row).key === key);
  const cardMoney = new Map(comparison.map(card => [card.key, transactionMoney(cardRows(card.key), currency)]));

  // Sort comparison data
  const sortedComparison = [...comparison].sort((a, b) => {
    if (sortKey === 'totalSpend') {
      const aState = cardMoney.get(a.key)!, bState = cardMoney.get(b.key)!;
      if (aState.status === 'blocked' || bState.status === 'blocked') return aState.status === bState.status ? a.key.localeCompare(b.key) : aState.status === 'blocked' ? 1 : -1;
      const units = (aState.status === 'ready' ? aState.currency.code : currency.code).localeCompare(bState.status === 'ready' ? bState.currency.code : currency.code);
      if (units) return units;
    }
    const aVal = a[sortKey];
    const bVal = b[sortKey];
    if (aVal === null) return bVal === null ? 0 : 1;
    if (bVal === null) return -1;
    return sortDesc ? bVal - aVal : aVal - bVal;
  });

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDesc(!sortDesc);
    } else {
      setSortKey(key);
      setSortDesc(true);
    }
  };

  return (
    <TooltipProvider>
    <Card>
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-2">
            <CardTitle className="flex items-center gap-2 text-base">
              <CreditCard className="w-4 h-4 text-primary" />Card Comparison
            </CardTitle>
            {period && <p className="text-sm text-muted-foreground">{formatPeriodLabel(period.start, period.end)}</p>}
          </div>
          <div className="flex flex-wrap gap-3">
            <div className="space-y-1">
              <p className="text-sm text-muted-foreground">Ending month</p>
              <Select value={endingMonth ? format(endingMonth, 'yyyy-MM') : ''} onValueChange={setSelectedMonth} disabled={!endingMonth}>
                <SelectTrigger aria-label="Card comparison ending month" className="min-h-11 w-[160px]"><SelectValue placeholder="No dated records" /></SelectTrigger>
                <SelectContent>{availableMonths.map(month => <SelectItem key={format(month, 'yyyy-MM')} value={format(month, 'yyyy-MM')}>{format(month, 'MMM yyyy')}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <p className="text-sm text-muted-foreground">Period length</p>
              <Select value={periodMonths} onValueChange={setPeriodMonths}>
                <SelectTrigger aria-label="Card comparison period length" className="min-h-11 w-[120px]"><SelectValue /></SelectTrigger>
                <SelectContent>{[1, 3, 6].map(months => <SelectItem key={months} value={String(months)}>{months} month{months === 1 ? '' : 's'}</SelectItem>)}</SelectContent>
              </Select>
            </div>
          </div>
        </div>
        <p className="text-sm text-muted-foreground">Spending uses imported transactions in this period; utilization is the latest recorded snapshot.</p>
        {sortKey === 'totalSpend' && new Set([...cardMoney.values()].flatMap(state => state.status === 'ready' ? [state.currency.code] : [])).size > 1 && <p className="text-sm text-muted-foreground">Amounts are sorted within each billed currency.</p>}
      </CardHeader>
      <CardContent>
        {!endingMonth ? <p className="text-sm text-muted-foreground">No dated card transactions available for comparison.</p> :
        <div role="region" aria-label="Card comparison results" tabIndex={0}
          className="max-h-[32rem] overflow-auto overscroll-contain rounded-lg border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&>[data-slot=table-container]]:overflow-visible">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Card</TableHead>
                <TableHead aria-sort={sortKey === 'totalSpend' ? sortDesc ? 'descending' : 'ascending' : 'none'}>
                  <button type="button" className="flex min-h-11 items-center gap-1 rounded focus-visible:outline-2 focus-visible:outline-ring" onClick={() => toggleSort('totalSpend')}>
                    Net spending<ArrowUpDown className="w-3 h-3" aria-hidden="true" />
                  </button>
                </TableHead>
                <TableHead aria-sort={sortKey === 'transactionCount' ? sortDesc ? 'descending' : 'ascending' : 'none'}>
                  <Tooltip>
                    <TooltipTrigger asChild><button type="button" className="flex min-h-11 items-center gap-1 rounded focus-visible:outline-2 focus-visible:outline-ring" onClick={() => toggleSort('transactionCount')}>
                      Spending transactions<ArrowUpDown className="w-3 h-3" aria-hidden="true" />
                    </button></TooltipTrigger>
                    <TooltipContent>Counts eligible purchases, charges, refunds and cashback. Bill payments and other non-spending activity are excluded.</TooltipContent>
                  </Tooltip>
                </TableHead>
                <TableHead aria-sort={sortKey === 'utilization' ? sortDesc ? 'descending' : 'ascending' : 'none'}>
                  <button type="button" className="flex min-h-11 items-center gap-1 rounded focus-visible:outline-2 focus-visible:outline-ring" onClick={() => toggleSort('utilization')}>
                    Latest recorded utilization<ArrowUpDown className="w-3 h-3" aria-hidden="true" />
                  </button>
                </TableHead>
                <TableHead>Cashback credited</TableHead>
                <TableHead>Category breakdown</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sortedComparison.map((card) => {
                const rows = cardRows(card.key);
                const readiness = cardMoney.get(card.key)!;
                const cashbackMoney = transactionMoney(monetaryRows(rows, ['cardCashback']), currency);
                const categories = Object.entries(card.categoryBreakdown).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
                const utilPercent = card.utilization === null ? null : formatUtilization(card.utilization);
                const utilColor = card.utilization === null ? 'text-muted-foreground' : getUtilizationTextColor(card.utilization);

                return (
                  <TableRow key={card.key}>
                    <TableCell className="font-medium">
                      {card.cardLabel}
                    </TableCell>
                    <TableCell className="font-mono">
                      {card.transactionCount > 0 ? formatCheckedMoney(card.totalSpend, readiness, currency) : <span className="font-sans text-muted-foreground">No recorded spending</span>}
                      <MonetaryNotice readiness={readiness} />
                    </TableCell>
                    <TableCell>{card.transactionCount}</TableCell>
                    <TableCell>
                      <div className="space-y-1">
                        <div className={`font-mono text-sm ${utilColor}`}>
                          {utilPercent === null ? 'Not available' : utilPercent}
                        </div>
                        {card.utilization !== null && <Progress aria-label={`Credit utilization for ${card.cardLabel}`} aria-valuetext={utilPercent ?? undefined} value={card.utilization * 100} className="h-1.5" />}
                        <p className="text-sm text-muted-foreground">{card.utilizationDate.date ? describeDateEvidence(card.utilizationDate) : 'Date unknown'}</p>
                        {card.utilizationNote && <Tooltip>
                          <TooltipTrigger asChild><button type="button" aria-label={`Utilization details for ${card.cardLabel}`} className="inline-flex size-11 items-center justify-center rounded focus-visible:outline-2 focus-visible:outline-ring"><Info className="size-4" /></button></TooltipTrigger>
                          <TooltipContent>{card.utilizationNote}</TooltipContent>
                        </Tooltip>}
                      </div>
                    </TableCell>
                    <TableCell>
                      <span className="font-mono">{formatCheckedMoney(card.cashback, cashbackMoney, currency)}</span>
                      <MonetaryNotice readiness={cashbackMoney} />
                      {card.cashback > 0 && <p className="text-sm text-muted-foreground">Included in net spending</p>}
                    </TableCell>
                    <TableCell>
                      {categories.length > 0 ? <details className="min-w-[12rem]">
                        <summary className="min-h-11 cursor-pointer py-3 rounded focus-visible:outline-2 focus-visible:outline-ring">{categories.length} categor{categories.length === 1 ? 'y' : 'ies'}</summary>
                        <ul className="max-h-48 space-y-2 overflow-y-auto pr-2">
                          {categories.map(([id, amount]) => {
                            const units = transactionMoney(monetaryRows(rows, CATEGORY_SPENDING_ROLES).filter(row => (row.category?.id || 'uncategorized') === id), currency);
                            return <li key={id} className="space-y-1 text-sm"><div className="flex justify-between gap-3">
                              <span>{getCategoryDisplay(id).name}</span><span className="font-mono">{formatCheckedMoney(amount, units, currency)}</span>
                            </div><MonetaryNotice readiness={units} /></li>;
                          })}
                        </ul>
                      </details> : <span className="text-sm text-muted-foreground">No category spending</span>}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>}
      </CardContent>
    </Card>
    </TooltipProvider>
  );
}
