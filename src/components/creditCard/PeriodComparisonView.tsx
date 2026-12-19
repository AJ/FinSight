"use client";

import { isSameMonth } from 'date-fns';
import { useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { BarChart3, Calendar, TableIcon } from "lucide-react";
import { Button } from '@/components/ui/button';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { Currency } from '@/types';
import { useSettingsStore } from "@/lib/store/settingsStore";
import { formatCurrency } from "@/lib/currencyFormatter";
import { comparableMoney, comparisonMoneyCurrency, formatCheckedMoney } from '@/lib/analytics/monetaryPresentation';
import { MonetaryNotice } from '@/components/shared/MonetaryNotice';
import { CategoryComparisonTable, PercentageChange, comparisonReason } from './CategoryComparisonTable';
import { CategoryComparisonChart } from './CategoryComparisonChart';
import {
  formatPeriodLabel,
  type PeriodComparisonResult,
} from "./periodComparison";

function ComparisonChange({ comparison, currency }: { comparison: PeriodComparisonResult; currency: Currency }) {
  const { amountChange, change, previousData, currentData } = comparison;
  if (amountChange === null) return <PercentageChange previous={previousData.total} percent={null}
    reason={comparisonReason(currentData, previousData)} />;
  return (
    <div className={`text-center font-mono ${amountChange > 0 ? 'text-destructive' : amountChange < 0 ? 'text-success' : 'text-muted-foreground'}`}>
      <div className="break-all">{amountChange > 0 ? '+' : ''}{formatCurrency(amountChange, currency)}</div>
      <div className="text-sm"><PercentageChange previous={previousData.total} percent={change} /></div>
    </div>
  );
}

export function PeriodComparisonView({ comparison }: { comparison: PeriodComparisonResult | null }) {
  const currency = useSettingsStore((state) => state.currency);
  const [view, setView] = useState<'table' | 'chart'>('table');
  if (!comparison) {
    return <Card>
      <CardHeader><CardTitle className="text-base">Period Comparison</CardTitle></CardHeader>
      <CardContent><p className="text-sm text-muted-foreground">No dated card transactions available for comparison.</p></CardContent>
    </Card>;
  }
  const { currentPeriod, previousPeriod, currentData, previousData,
    currentTransactionCount, previousTransactionCount } = comparison;
  const currentMoney = currentData.money;
  const previousMoney = previousData.money;
  const canCompare = comparableMoney(currentMoney, previousMoney);
  const comparisonCurrency = comparisonMoneyCurrency(currentMoney, previousMoney, currency);

  return (
    <TooltipProvider>
    <Card>
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <CardTitle className="flex items-center gap-2 text-base">
            <Calendar className="w-4 h-4 text-primary" />
            Period Comparison
          </CardTitle>
          <div className="space-y-1">
            <p id="comparison-visualization-label" className="text-sm text-muted-foreground">Visualization</p>
            <div role="group" aria-labelledby="comparison-visualization-label" className="flex h-11 rounded-md border p-1">
              <Button variant={view === 'chart' ? 'default' : 'ghost'} aria-pressed={view === 'chart'} className="h-full gap-2" onClick={() => setView('chart')}><BarChart3 aria-hidden="true" className="size-4" />Bar chart</Button>
              <Button variant={view === 'table' ? 'default' : 'ghost'} aria-pressed={view === 'table'} className="h-full gap-2" onClick={() => setView('table')}><TableIcon aria-hidden="true" className="size-4" />Table</Button>
            </div>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">Net card spending across all cards, by calendar period. Imported records may not cover every month.</p>
        {/* Summary */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pb-4 border-b items-start">
          {/* Previous Period */}
          <div className="text-center">
            <p className="text-sm text-muted-foreground mb-1">Previous net spending</p>
            <p className="text-xs text-muted-foreground">
              {formatPeriodLabel(previousPeriod.start, previousPeriod.end)}
            </p>
            <p className="font-mono font-semibold mt-1">
              {previousTransactionCount > 0 ? formatCheckedMoney(previousData.total, previousMoney, currency) : <span className="font-sans text-sm font-normal text-muted-foreground">No spending recorded</span>}
            </p>
            <MonetaryNotice readiness={previousMoney} />
          </div>

          {/* Change */}
          <div className="text-center">
            <p className="text-sm text-muted-foreground mb-1">Change</p>
            <p className="hidden sm:block text-xs text-muted-foreground invisible" aria-hidden="true">{formatPeriodLabel(currentPeriod.start, currentPeriod.end)}</p>
            <div className="mt-1 font-semibold">
              <ComparisonChange comparison={comparison} currency={comparisonCurrency} />
            </div>
            {!canCompare && currentMoney.status === 'ready' && previousMoney.status === 'ready' && <p className="mt-2 text-sm text-muted-foreground">Different billed currencies; no conversion applied.</p>}
          </div>

          {/* Current Period */}
          <div className="text-center">
            <p className="text-sm text-muted-foreground mb-1">Current net spending</p>
            <p className="text-xs text-muted-foreground">
              {formatPeriodLabel(currentPeriod.start, currentPeriod.end)}
            </p>
            <p className="font-mono font-semibold mt-1">
              {currentTransactionCount > 0 ? formatCheckedMoney(currentData.total, currentMoney, currency) : <span className="font-sans text-sm font-normal text-muted-foreground">No spending recorded</span>}
            </p>
            <MonetaryNotice readiness={currentMoney} />
            {isSameMonth(currentPeriod.end, new Date()) && <p className="mt-2 text-xs text-amber-600 dark:text-amber-400">Month in progress</p>}
          </div>
        </div>

        <div className={`h-96 min-w-0 ${view === 'chart' ? 'md:h-[36rem]' : ''}`}>
          {view === 'table' ? <CategoryComparisonTable current={currentData} previous={previousData} currency={currency} className="h-full" />
            : canCompare ? <CategoryComparisonChart comparison={comparison} currency={comparisonCurrency} />
              : <p role="status" className="text-sm text-muted-foreground">A combined comparison chart cannot use incompatible or invalid monetary inputs. Use Table to inspect the recorded groups.</p>}
        </div>
      </CardContent>
    </Card>
    </TooltipProvider>
  );
}
