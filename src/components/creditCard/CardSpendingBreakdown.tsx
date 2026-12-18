"use client";

import { useMemo } from 'react';
import { CreditCard, ArrowUpRight, Info } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Tooltip as InfoTooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { spendingContributionOf, type Period } from '@/lib/analytics';
import type { Transaction } from '@/types';
import { computeTotalSpend } from './spendingAggregation';
import { buildCardDetails } from './cardActivityDetails';
import { CardActivityDialog } from './CardActivityDialog';
import { monetaryRows, SPENDING_ROLES, formatCheckedMoney, transactionMoney, moneyIssue } from '@/lib/analytics/monetaryPresentation';

/** Selected-period spending only; statement balances and due dates are independent. */
export function CardSpendingBreakdown({ transactions: ccTransactions, activityTransactions, period, periodLabel }: {
  transactions: Transaction[]; activityTransactions: Transaction[]; period: Period | null; periodLabel: string;
}) {
  const currency = useSettingsStore(state => state.currency);
  const cardData = useMemo(() => period ? buildCardDetails(activityTransactions, period, currency) : [], [activityTransactions, period, currency]);
  const contributors = useMemo(() => monetaryRows(ccTransactions, SPENDING_ROLES), [ccTransactions]);
  const readiness = useMemo(() => transactionMoney(contributors, currency), [contributors, currency]);
  const money = (amount: number) => formatCheckedMoney(amount, readiness, currency);
  const totalSpend = useMemo(() => readiness.status === 'blocked' ? NaN : computeTotalSpend(contributors), [contributors, readiness]);
  const cashbackRows = useMemo(() => monetaryRows(contributors, ['cardCashback']), [contributors]);
  const cashbackMoney = useMemo(() => transactionMoney(cashbackRows, currency), [cashbackRows, currency]);
  const cashback = useMemo(() => cashbackMoney.status === 'blocked' ? NaN : cashbackRows.reduce(
    (sum, transaction) => sum + spendingContributionOf(transaction).cardCashback, 0,
  ), [cashbackRows, cashbackMoney]);

  return (
    <Card className="min-w-0 md:max-h-[26rem] lg:h-[26rem]">
      <CardHeader className="shrink-0 pb-2">
        <CardTitle className="flex items-center gap-2 text-sm">
          <CreditCard className="w-4 h-4 text-primary" />
          By Card
        </CardTitle>
      </CardHeader>
      <CardContent
        role="region"
        aria-label="Spending by card"
        tabIndex={0}
        className="min-h-0 space-y-4 md:flex-1 md:overflow-y-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <div className="border-b pb-3">
          <p className="text-sm text-muted-foreground">Net card spending</p>
          <p className="mt-1 text-2xl font-semibold tabular-nums break-words">{ccTransactions.length > 0 ? money(totalSpend) : 'No recorded spending'}</p>
          <p className="mt-2 text-sm text-muted-foreground">
            {ccTransactions.length} spending transaction{ccTransactions.length === 1 ? '' : 's'} · {periodLabel}
          </p>
          {moneyIssue(readiness) && <p role="status" className="mt-2 text-sm text-muted-foreground">{moneyIssue(readiness)}</p>}
        </div>
        {cardData.length > 0 ? (
          <div className="space-y-3">
            {cardData.map((card) => (
              <CardActivityDialog key={card.key} card={card} currency={currency} periodLabel={periodLabel}>
                <button type="button" aria-label={`View details for ${card.label}`} className="block min-h-11 w-full cursor-pointer rounded p-2 text-left hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  <div className="flex items-center justify-between gap-3 text-sm">
                    <span className="min-w-0 break-words">{card.label}</span>
                    <span className="flex shrink-0 items-center gap-2"><span className="font-mono font-medium tabular-nums">{card.transactionCount === 0 && !card.billedCurrency
                      ? 'No recorded spending' : formatCheckedMoney(card.amount, card.spendingReadiness, card.billedCurrency ?? currency)}</span><ArrowUpRight className="size-4 text-muted-foreground" aria-hidden="true" /></span>
                  </div>
                {card.transactionCount === 0 && <p className="mt-1 text-sm text-muted-foreground">Activity only</p>}
                {card.percentage !== null && card.amount > 0 && readiness.status !== 'blocked' && <div className="mt-2 h-2 bg-muted rounded-full overflow-hidden">
                  <div
                    className="h-full rounded-full transition-all"
                    style={{
                      width: `${card.percentage}%`,
                      backgroundColor: card.color,
                    }}
                  />
                </div>}
                </button>
              </CardActivityDialog>
            ))}
          </div>
        ) : (
          <div className="text-sm text-muted-foreground text-center py-4">No card data</div>
        )}
        {cashbackRows.length > 0 && (
          <div className="shrink-0 border-t pt-3">
            <div className="flex items-center justify-between gap-3 text-sm">
              <div className="flex items-center gap-1">
                <span className="text-muted-foreground">Cashback credited</span>
                <TooltipProvider>
                  <InfoTooltip>
                    <TooltipTrigger asChild>
                      <button type="button" aria-label="How cashback affects spending"
                        className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                        <Info className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>Cashback reduces net card spending and each card’s total. It is not allocated to categories or merchants.</TooltipContent>
                  </InfoTooltip>
                </TooltipProvider>
              </div>
              <span className="font-mono font-medium tabular-nums">{formatCheckedMoney(cashback, cashbackMoney, currency)}</span>
            </div>
            <p className="text-sm text-muted-foreground">Included in net spending</p>
            {moneyIssue(cashbackMoney) && <p role="status" className="text-sm text-muted-foreground">{moneyIssue(cashbackMoney)}</p>}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
