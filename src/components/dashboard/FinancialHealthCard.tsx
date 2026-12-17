'use client';

import { useMemo } from 'react';
import { Card, CardContent } from '@/components/ui/card';
import { Progress } from '@/components/ui/progress';
import { ScoreRing } from './ScoreRing';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { formatCurrency } from '@/lib/currencyFormatter';
import { TrendingUp, TrendingDown, Lightbulb, AlertTriangle } from 'lucide-react';
import { computeMonthlyFinancials } from './financialHealth';
import { analyzeNetPosition } from '@/lib/analytics';
import { monetaryRows, transactionMoney, resolvedMoneyCurrency, BANK_FLOW_ROLES } from '@/lib/analytics/monetaryPresentation';
import { MonetaryNotice } from '@/components/shared/MonetaryNotice';
import { SourceType } from '@/types';
import { useLocalCalendarDay } from '@/lib/useLocalCalendarDay';

export function FinancialHealthCard() {
  const transactions = useTransactionStore((state) => state.transactions);
  const bankSummaries = useTransactionStore((state) => state.bankSummaries);
  const baseCurrency = useSettingsStore((state) => state.currency);
  const readiness = useMemo(() => transactionMoney(monetaryRows(transactions, BANK_FLOW_ROLES, SourceType.Bank), baseCurrency), [transactions, baseCurrency]);
  const currency = resolvedMoneyCurrency(readiness, baseCurrency);
  const getUtilization = useCreditCardStore((state) => state.getUtilization);
  const getAllUniqueCards = useCreditCardStore((state) => state.getAllUniqueCards);
  const statements = useCreditCardStore((state) => state.statements);
  const getPaymentBehavior = useCreditCardStore((state) => state.getPaymentBehavior);
  const today = useLocalCalendarDay();

  const monthlyData = useMemo(() => {
    if (!today || readiness.status === 'blocked') return { hasData: false as const };
    const hasCCData = getAllUniqueCards().length > 0;
    const asOf = new Date();
    const utilization = getUtilization(asOf);
    const position = analyzeNetPosition(bankSummaries, statements, asOf, { allowUndatedBank: true });
    const netPosition = position.incomplete || currency.code !== baseCurrency.code ? undefined : position.value;
    const paymentBehavior = hasCCData ? getPaymentBehavior(12, asOf) : undefined;
    return computeMonthlyFinancials(
      transactions, utilization.missingIds.length ? undefined : utilization.aggregate ?? undefined, hasCCData,
      netPosition,
      paymentBehavior?.fullPayRate ?? undefined,
      paymentBehavior?.onTimeRate ?? undefined,
    );
  }, [transactions, bankSummaries, getUtilization, getAllUniqueCards, statements, getPaymentBehavior, readiness, currency.code, baseCurrency.code, today]);

  if (readiness.status === 'blocked') return <Card className="h-full"><CardContent className="space-y-3 p-4">
    <h2 className="text-base font-semibold">Financial Health</h2><MonetaryNotice readiness={readiness} />
  </CardContent></Card>;

  if (!monthlyData.hasData) {
    return null;
  }

  const {
    totalSavings,
    savingsTrend,
    score,
    scoreLabel,
    metrics,
    projectedAnnualSavings,
    monthDisplay,
    isNegativeSavings,
    isPartial,
  } = monthlyData;

  const isTrendPositive = savingsTrend > 0;
  // Round the magnitude so both +0.5% and -0.5% display a one-point change.
  const roundedTrendMagnitude = Math.round(Math.abs(savingsTrend));
  const isTrendZero = roundedTrendMagnitude === 0;

  return (
    <Card className="bg-gradient-to-br from-card via-card to-muted/20 border-border h-full">
      <CardContent className="p-4 flex flex-col items-center text-center">
        {/* Score Ring */}
        <div className="flex-shrink-0 mb-3">
          {score === null ? <div className="space-y-1 py-3">
            <h2 className="text-base font-semibold">Financial Health</h2>
            <p className="text-lg text-muted-foreground">Score not available</p>
            <p className="text-sm text-muted-foreground">Payment history cannot be established. Available factors are shown below.</p>
          </div> : <ScoreRing
            score={score}
            label={scoreLabel}
          />}
        </div>

        {/* Headline */}
        <h2 className="text-base font-bold text-foreground mb-1">
          {isNegativeSavings ? (
            <>
              Overspent by {formatCurrency(Math.abs(totalSavings), currency, false)}
            </>
          ) : (
            <>
              Saved {formatCurrency(totalSavings, currency, false)}
            </>
          )}
        </h2>

        {/* Period */}
        <p className="text-xs text-muted-foreground mb-2">
          {monthDisplay}
        </p>

        {/* Trend */}
        {isTrendZero ? (
          <p className="text-muted-foreground text-xs mb-3">
            No change vs prev month
          </p>
        ) : (
          <div className={`flex items-center gap-1 text-xs font-medium mb-3 ${
            isTrendPositive ? 'text-success' : 'text-destructive'
          }`}>
            {isTrendPositive ? (
              <TrendingUp className="w-3 h-3" />
            ) : (
              <TrendingDown className="w-3 h-3" />
            )}
            <span>
              {isTrendPositive ? '+' : '-'}{roundedTrendMagnitude}% vs prev
            </span>
          </div>
        )}

        {/* Partial score disclaimer */}
        {isPartial && score !== null && (
          <p className="text-[10px] text-muted-foreground/70 mb-2 italic">
            Partial score — some required inputs are unavailable
          </p>
        )}

        {/* Tip */}
        <div className={`flex items-start gap-2 text-xs rounded-lg p-2.5 ${
          isNegativeSavings
            ? 'text-destructive-foreground bg-destructive/10'
            : 'text-muted-foreground bg-muted/30'
        }`}>
          {isNegativeSavings ? (
            <AlertTriangle className="w-3 h-3 mt-0.5 text-destructive flex-shrink-0" />
          ) : (
            <Lightbulb className="w-3 h-3 mt-0.5 text-warning flex-shrink-0" />
          )}
          <p className="text-left">
            {projectedAnnualSavings < 0 ? (
              <>
                On track to lose{' '}
                <span className="font-semibold text-destructive">
                  {formatCurrency(Math.abs(projectedAnnualSavings), currency, false)}
                </span>{' '}
                this year.
              </>
            ) : (
              <>
                On track to save{' '}
                <span className="font-semibold text-foreground">
                  {formatCurrency(projectedAnnualSavings, currency, false)}
                </span>{' '}
                this year.
              </>
            )}
          </p>
        </div>

        {/* Breakdown */}
        <div className="mt-3 pt-3 border-t border-border w-full self-stretch">
          <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wide mb-3">
            Breakdown
          </h3>
          <div className="space-y-2">
            {metrics.map((metric) => (
              <div key={metric.label} className="flex items-center gap-2">
                <span className="w-16 text-xs text-muted-foreground text-left">
                  {metric.label}
                </span>
                <Progress
                  aria-label={`${metric.label} score`}
                  value={metric.value}
                  className="flex-1 h-1.5"
                />
                <span className={`w-12 text-[10px] text-right font-medium ${
                  metric.statusType === 'good' ? 'text-success' :
                  metric.statusType === 'warning' ? 'text-warning' :
                  'text-destructive'
                }`}>
                  {metric.status}
                </span>
              </div>
            ))}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
