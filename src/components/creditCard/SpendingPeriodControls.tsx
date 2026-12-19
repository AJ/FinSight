"use client";

import { useMemo, useState, type ReactNode } from 'react';
import { format } from 'date-fns';
import { Info } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { SourceType, type Transaction } from '@/types';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { CARD_SPENDING_PERIOD_MONTHS, computePeriodComparison, filterByPeriod, formatPeriodLabel, getComparisonMonths } from './periodComparison';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { useInsightsStore } from '@/lib/store/insightsStore';
import type { CreditCardStatement } from '@/types/creditCard';
import { statementDateEvidence } from '@/lib/statements/statementDates';

const NO_STATEMENTS: CreditCardStatement[] = [];

/** Keep selection above the tab panels so unmounting an inactive chart cannot reset it. */
export function useSpendingPeriod(transactions: Transaction[], statements: CreditCardStatement[] = NO_STATEMENTS) {
  const currency = useSettingsStore(state => state.currency);
  const [periodMonths, setPeriodMonths] = useState('3');
  const [selectedMonth, setSelectedMonth] = useState('');
  const availableMonths = useMemo(() => getComparisonMonths(transactions, statements.flatMap(statement => {
    const date = statementDateEvidence(statement).date;
    return date ? [date] : [];
  })), [transactions, statements]);
  const endingMonth = availableMonths.find(month => format(month, 'yyyy-MM') === selectedMonth) ?? availableMonths[0];
  const comparison = useMemo(() => endingMonth
    ? computePeriodComparison(transactions, Number(periodMonths), endingMonth, currency) : null,
  [transactions, periodMonths, endingMonth, currency]);
  const selectedTransactions = comparison?.currentData.rows ?? [];
  const activityTransactions = useMemo(() => comparison
    ? filterByPeriod(transactions.filter(row => row.sourceType === SourceType.CreditCard),
      comparison.currentPeriod.start, comparison.currentPeriod.end) : [], [transactions, comparison]);

  return { periodMonths, setPeriodMonths, endingMonth, availableMonths, setSelectedMonth,
    comparison, transactions: selectedTransactions, activityTransactions,
    periodLabel: comparison ? formatPeriodLabel(comparison.currentPeriod.start, comparison.currentPeriod.end) : '' };
}

export function SpendingPeriodControls({ period, cardCharges = false, action, status }: {
  period: ReturnType<typeof useSpendingPeriod>; cardCharges?: boolean;
  action?: ReactNode; status?: ReactNode;
}) {
  const periodLocked = useInsightsStore(state => state.activeRequest?.scope === 'credit_card');
  if (!period.endingMonth || !period.comparison) return null;
  const title = cardCharges ? 'Card charges period' : 'Spending period';
  const selectors = <div className="flex flex-wrap items-end gap-3 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring @[52rem]:col-start-3 @[52rem]:row-start-1"
    tabIndex={periodLocked ? 0 : undefined} role={periodLocked ? 'group' : undefined}
    aria-label={periodLocked ? 'Spending period selectors locked while insights generate' : undefined}>
      <div className="space-y-1">
        <p className="text-sm text-muted-foreground">Ending month</p>
        <Select disabled={periodLocked} value={format(period.endingMonth, 'yyyy-MM')} onValueChange={period.setSelectedMonth}>
          <SelectTrigger aria-label="Ending month" className="min-h-11 w-[160px]"><SelectValue /></SelectTrigger>
          <SelectContent>{period.availableMonths.map(month => <SelectItem key={format(month, 'yyyy-MM')} value={format(month, 'yyyy-MM')}>{format(month, 'MMM yyyy')}</SelectItem>)}</SelectContent>
        </Select>
      </div>
      <div className="space-y-1">
        <p className="text-sm text-muted-foreground">Period length</p>
        <Select disabled={periodLocked} value={period.periodMonths} onValueChange={period.setPeriodMonths}>
          <SelectTrigger aria-label="Period length" className="min-h-11 w-[120px]"><SelectValue /></SelectTrigger>
          <SelectContent>{CARD_SPENDING_PERIOD_MONTHS.map(months => <SelectItem key={months} value={String(months)}>{months} month{months === 1 ? '' : 's'}</SelectItem>)}</SelectContent>
        </Select>
      </div>
    </div>;
  return <section aria-label={title} className="@container min-w-0 rounded-lg border bg-card px-4 py-3">
    <div className={`grid min-w-0 gap-2 @[52rem]:grid-cols-[minmax(0,1fr)_var(--period-action-width)_18.25rem] @[52rem]:items-end @[52rem]:gap-x-3 ${action ? '[--period-action-width:14.5rem]' : '[--period-action-width:0px]'}`}>
      <div className="flex flex-wrap items-center justify-between gap-4 @[52rem]:contents">
        <div className="@[52rem]:self-center">
          <div className="flex items-center gap-1">
            <h2 className="text-base font-semibold">{title}</h2>
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button type="button" aria-label={`What the ${title.toLowerCase()} filters`} className="inline-flex size-11 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                    <Info className="size-4" aria-hidden="true" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>{cardCharges
                  ? 'The selected period filters card charges and statement figures. Statement History shows all imported statements.'
                  : 'The selected period filters spending and card activity details. Statement balances and due dates are unchanged.'}</TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </div>
          <p className="text-sm text-muted-foreground">{period.periodLabel} · Calendar dates</p>
        </div>
        {periodLocked ? <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>{selectors}</TooltipTrigger>
            <TooltipContent>You can change the period once insights finish generating or you cancel.</TooltipContent>
          </Tooltip>
        </TooltipProvider> : selectors}
      </div>
      {action && <div className="w-(--period-action-width) max-w-full @[52rem]:col-start-2 @[52rem]:row-start-1">{action}</div>}
      {status && <div className="min-w-0 text-sm @[52rem]:col-start-2 @[52rem]:col-end-4">{status}</div>}
    </div>
  </section>;
}
