"use client";

import { useMemo } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tooltip } from "recharts";
import { Bar, BarChart as RechartsBarChart, XAxis, YAxis, CartesianGrid, ReferenceLine, ResponsiveContainer as BarResponsive } from "recharts";
import { CreditCard, TrendingUp } from "lucide-react";
import { useSettingsStore } from "@/lib/store/settingsStore";
import { formatCurrency } from "@/lib/currencyFormatter";
import { DimensionalAnalysisView } from "./DimensionalAnalysisView";
import { PeriodComparisonView } from "./PeriodComparisonView";
import { formatPeriodLabel, type PeriodComparisonResult } from './periodComparison';
import type { Transaction } from '@/types';
import { resolvedMoneyCurrency } from '@/lib/analytics/monetaryPresentation';
import { MonetaryNotice } from '@/components/shared/MonetaryNotice';
import {
  computeMonthlyTrend,
} from "./spendingAggregation";

/**
 * Spending Tab
 *
 * Shows spending breakdown by:
 * - Category / merchant / domestic-international breakdown
 * - Monthly Trend (bar chart)
 * - Calendar-period comparison
 */

export function SpendingTab({ transactions: ccTransactions, comparison, months }: {
  transactions: Transaction[];
  comparison: PeriodComparisonResult | null;
  months: number;
}) {
  const baseCurrency = useSettingsStore((state) => state.currency);
  const readiness = comparison?.currentData.money ?? { status: 'empty' as const };
  const currency = resolvedMoneyCurrency(readiness, baseCurrency);
  const endingMonth = comparison?.currentPeriod.end;
  const periodLabel = comparison ? formatPeriodLabel(comparison.currentPeriod.start, comparison.currentPeriod.end) : '';

  // The trend uses the same calendar window as every other spending widget.
  const monthlyData = useMemo(
    () => endingMonth && readiness.status !== 'blocked' ? computeMonthlyTrend(ccTransactions, months, endingMonth, currency) : [],
    [ccTransactions, months, endingMonth, readiness.status, currency],
  );

  if (!endingMonth) {
    return (
      <Card>
        <CardContent className="py-12 text-center">
          <CreditCard className="w-12 h-12 text-muted-foreground mx-auto mb-4" />
          <h3 className="text-lg font-semibold mb-2">No Spending Data</h3>
          <p className="text-sm text-muted-foreground">
            No dated card transactions are available for spending analysis.
          </p>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-6">
      <DimensionalAnalysisView transactions={ccTransactions} periodLabel={periodLabel} />

      {/* Row 2: Monthly Trend */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-sm">
            <TrendingUp className="w-4 h-4 text-primary" />
            Monthly Spending Trend
          </CardTitle>
          <p className="text-sm text-muted-foreground">{periodLabel} · Imported transactions</p>
        </CardHeader>
        <CardContent>
          {readiness.status === 'blocked' ? <div className="h-[260px]"><MonetaryNotice readiness={readiness} /></div> : readiness.status === 'empty'
            ? <p className="flex h-[260px] items-center justify-center text-muted-foreground">No spending recorded in this period.</p>
            : <BarResponsive width="100%" height={260}>
            <RechartsBarChart data={monthlyData} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="oklch(0.32 0.01 55)" />
              <XAxis
                dataKey="month"
                axisLine={false}
                tickLine={false}
                tick={{ fill: "oklch(0.60 0.01 55)", fontSize: 11 }}
              />
              <YAxis
                width={85}
                domain={[monthlyData.some(month => month.amount !== null && month.amount < 0) ? 'auto' : 0,
                  monthlyData.some(month => month.amount !== null && month.amount > 0) ? 'auto' : monthlyData.some(month => month.amount !== null && month.amount < 0) ? 0 : 'auto']}
                tickCount={5}
                axisLine={false}
                tickLine={false}
                tick={{ fill: "oklch(0.60 0.01 55)", fontSize: 11 }}
                tickFormatter={(v) => formatCurrency(v, currency)}
              />
              <Tooltip
                cursor={false}
                filterNull={false}
                contentStyle={{
                  backgroundColor: "oklch(0.20 0.008 55)",
                  border: "1px solid oklch(0.32 0.01 55)",
                  borderRadius: "6px",
                }}
                labelStyle={{ color: "oklch(0.96 0.005 55)" }}
                formatter={(value) => [typeof value === 'number' ? formatCurrency(value, currency) : 'No spending recorded', "Spending"]}
              />
              <ReferenceLine y={0} stroke="var(--muted-foreground)" />
              <Bar dataKey="amount" fill="oklch(0.65 0.185 45)" radius={[4, 4, 0, 0]} isAnimationActive={false} />
            </RechartsBarChart>
          </BarResponsive>}
        </CardContent>
      </Card>

      {/* Row 3: Period Comparison */}
      <PeriodComparisonView comparison={comparison} />
    </div>
  );
}
