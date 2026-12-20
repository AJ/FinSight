"use client";

import { useMemo, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { BarChart3, ChevronDown, ChevronUp, TableIcon } from "lucide-react";
import { useSettingsStore } from "@/lib/store/settingsStore";
import type { GroupingDimension } from '@/lib/creditCard/dimensionalAnalysis';
import type { Transaction } from '@/types';
import { SpendingBarChart } from "./SpendingBarChart";
import { SpendingAnalysisTable } from './SpendingAnalysisTable';
import { prepareSpendingGroups } from './spendingMoney';
import { formatCheckedMoney } from '@/lib/analytics/monetaryPresentation';
import { MonetaryNotice } from '@/components/shared/MonetaryNotice';
import { CountrySpendingBreakdown } from './CountrySpendingBreakdown';

const DEFAULT_MERCHANT_LIMIT = 10;
const DIMENSIONS: { value: GroupingDimension; label: string }[] = [
  { value: "category", label: "Category" },
  { value: "merchant", label: "Merchant" },
  { value: "country", label: "Domestic / International" },
];

/**
 * Dimensional Analysis View
 *
 * One breakdown surface for the calendar records selected in Spending.
 * General cashback stays separate rather than implying a purchase attribution.
 */
export function DimensionalAnalysisView({ transactions, periodLabel }: { transactions: Transaction[]; periodLabel: string }) {
  const baseCurrency = useSettingsStore((state) => state.currency);
  const [dimension, setDimension] = useState<GroupingDimension>("category");
  const [viewType, setViewType] = useState<"bar" | "table">("bar");
  const [showAllMerchants, setShowAllMerchants] = useState(false);
  const prepared = useMemo(() => prepareSpendingGroups(transactions, dimension, baseCurrency),
    [transactions, dimension, baseCurrency]);
  const { groups: rows, currency, netReadiness, cashbackCount, cashbackReadiness, cashback,
    groupedTotal, total, groupedCount } = prepared;
  const chartRows = useMemo(() => {
    if (dimension !== 'merchant') return rows;
    const ranked = [...rows].sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount) || a.key.localeCompare(b.key));
    return showAllMerchants ? ranked : ranked.slice(0, DEFAULT_MERCHANT_LIMIT);
  }, [rows, dimension, showAllMerchants]);

  return (
    <Card className="min-w-0">
      <CardHeader className="min-w-0 pb-2">
        <div className="flex min-w-0 max-w-full flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 max-w-full">
            <CardTitle className="flex flex-wrap items-center gap-2 text-base">
              <BarChart3 className="w-4 h-4 text-primary" />
              Spending Breakdown
            </CardTitle>
            <p className="mt-2 text-sm text-muted-foreground">{periodLabel || 'No dated card transactions available'}</p>
          </div>
          <div className="flex min-w-0 max-w-full flex-wrap items-end gap-3">
            {/* Dimension Selector */}
            <div className="min-w-0 max-w-full space-y-1">
            <p className="text-sm text-muted-foreground">Group by</p>
            <Select
              value={dimension}
              onValueChange={(v) => setDimension(v as GroupingDimension)}
            >
              <SelectTrigger aria-label="Group by" className="min-h-11 w-[220px] max-w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {DIMENSIONS.map((dim) => (
                  <SelectItem key={dim.value} value={dim.value}>
                    {dim.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            </div>

            {/* View Type Toggle */}
            <div className="min-w-0 max-w-full space-y-1">
            <p id="spending-visualization-label" className="text-sm text-muted-foreground">Visualization</p>
            <div role="group" aria-labelledby="spending-visualization-label" className="flex min-h-11 max-w-full flex-wrap rounded-md border p-1">
              <Button
                variant={viewType === "bar" ? "default" : "ghost"}
                aria-pressed={viewType === 'bar'}
                className="h-auto min-h-8 max-w-full gap-2 py-1 whitespace-normal"
                onClick={() => setViewType("bar")}
              >
                <BarChart3 aria-hidden="true" className="w-4 h-4" /> Bar chart
              </Button>
              <Button
                variant={viewType === "table" ? "default" : "ghost"}
                aria-pressed={viewType === 'table'}
                className="h-auto min-h-8 max-w-full gap-2 py-1 whitespace-normal"
                onClick={() => setViewType("table")}
              >
                <TableIcon aria-hidden="true" className="w-4 h-4" /> Table
              </Button>
            </div>
            </div>
          </div>
        </div>
      </CardHeader>
      <CardContent className="min-w-0 space-y-4">
        <p className="text-sm text-muted-foreground">{groupedCount} grouped transaction{groupedCount === 1 ? '' : 's'} · Payments excluded</p>
        <div className="flex h-80 min-w-0 flex-col gap-2">
          {viewType === 'bar' && dimension === 'merchant' && rows.length > 0 && prepared.readiness.status !== 'blocked' && (
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
              <span>Showing {chartRows.length} of {rows.length} merchants · Largest absolute net amounts</span>
              {rows.length > DEFAULT_MERCHANT_LIMIT && <Button variant="outline" size="sm" className="cursor-pointer text-foreground" aria-expanded={showAllMerchants} onClick={() => setShowAllMerchants(value => !value)}>
                {showAllMerchants ? 'Show top 10' : 'Show all merchants'}
                {showAllMerchants ? <ChevronUp aria-hidden="true" className="size-4" /> : <ChevronDown aria-hidden="true" className="size-4" />}
              </Button>}
            </div>
          )}
          {dimension === 'country' ? <CountrySpendingBreakdown transactions={transactions}
            domestic={rows.find(row => row.key === 'Domestic')}
            domesticReadiness={prepared.states.get('Domestic') ?? { status: 'empty' }}
            readiness={prepared.readiness} base={baseCurrency} view={viewType} /> : <>
          {viewType === "bar" && (prepared.readiness.status === 'blocked'
            ? <MonetaryNotice readiness={prepared.readiness} />
            : <SpendingBarChart data={chartRows} currency={currency} limitLabelWidth={dimension === 'merchant'} className="min-h-0 flex-1" />)}
          {viewType === "table" && <SpendingAnalysisTable key={dimension} data={rows} currency={currency} moneyStates={prepared.states} className="h-full" />}
          </>}
        </div>
        <dl aria-label="Analysis reconciliation" className="space-y-3 rounded-lg border bg-muted/20 p-4 text-sm [overflow-wrap:anywhere]">
          <div className="flex flex-wrap justify-between gap-x-4 gap-y-1"><dt>Grouped spending after refunds{dimension === 'merchant' && <span className="text-muted-foreground"> · All merchants</span>}</dt><dd className="font-mono tabular-nums">{rows.length ? formatCheckedMoney(groupedTotal, prepared.readiness, baseCurrency) : 'No recorded grouped spending'}</dd></div>
          <MonetaryNotice readiness={prepared.readiness} />
          {cashbackCount > 0 && <div className="flex flex-wrap justify-between gap-2"><dt>Cashback deduction <span className="text-muted-foreground">· {cashbackCount} transaction{cashbackCount === 1 ? '' : 's'}, not allocated to groups</span></dt><dd className="font-mono tabular-nums">{formatCheckedMoney(cashback, cashbackReadiness, baseCurrency)}</dd></div>}
          <MonetaryNotice readiness={cashbackReadiness} />
          <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 border-t pt-3 font-semibold"><dt>Net card spending</dt><dd className="font-mono tabular-nums">{netReadiness.status !== 'empty' ? formatCheckedMoney(total, netReadiness, baseCurrency) : 'No spending recorded'}</dd></div>
          <MonetaryNotice readiness={netReadiness} />
        </dl>
      </CardContent>
    </Card>
  );
}
