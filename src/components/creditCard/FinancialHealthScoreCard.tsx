"use client";

import { useMemo } from "react";
import { useLocalCalendarDay } from '@/lib/useLocalCalendarDay';
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { Badge } from "@/components/ui/badge";
import { Activity } from "lucide-react";
import { useCreditCardStore } from "@/lib/store/creditCardStore";
import { useTransactionStore } from "@/lib/store/transactionStore";
import { computeMonthlyFinancials } from "@/components/dashboard/financialHealth";
import { analyzeNetPosition } from "@/lib/analytics";
import { useSettingsStore } from '@/lib/store/settingsStore';
import { SourceType } from '@/types';
import { monetaryRows, transactionMoney, resolvedMoneyCurrency, BANK_FLOW_ROLES } from '@/lib/analytics/monetaryPresentation';
import { MonetaryNotice } from '@/components/shared/MonetaryNotice';
import {
  getHealthScoreColor,
  getHealthBadgeVariant,
} from "@/lib/creditCard/creditCardClassification";

interface FinancialHealthScoreCardProps {
  /** Compact mode hides the factor breakdown. */
  compact?: boolean;
}

/**
 * Financial Health Score Card (credit-cards page).
 *
 * Unified onto the same four-factor score as the dashboard FinancialHealthCard — Savings Rate,
 * Credit Utilization, Net Position, and Payment Behavior — so the two pages can no longer
 * disagree. The old credit-card-only scorer (Utilization/Full-pay/On-time/Spending, living in
 * creditCardStore.getFinancialHealthScore) is gone; this card now reads the shared
 * `computeMonthlyFinancials`. Unknown card payment behavior leaves the headline
 * score unavailable instead of redistributing its weight. Other factors remain visible.
 */
export function FinancialHealthScoreCard({ compact = false }: FinancialHealthScoreCardProps) {
  const transactions = useTransactionStore((state) => state.transactions);
  const bankSummaries = useTransactionStore((state) => state.bankSummaries);
  const baseCurrency = useSettingsStore(state => state.currency);
  const readiness = useMemo(() => transactionMoney(monetaryRows(transactions, BANK_FLOW_ROLES, SourceType.Bank), baseCurrency), [transactions, baseCurrency]);
  const moneyCurrency = resolvedMoneyCurrency(readiness, baseCurrency);
  const getUtilization = useCreditCardStore((state) => state.getUtilization);
  const getAllUniqueCards = useCreditCardStore((state) => state.getAllUniqueCards);
  const statements = useCreditCardStore((state) => state.statements);
  const getPaymentBehavior = useCreditCardStore((state) => state.getPaymentBehavior);
  const today = useLocalCalendarDay();

  const hasCCData = statements.length > 0 && getAllUniqueCards().length > 0;

  const monthlyData = useMemo(() => {
    if (!today || !hasCCData || readiness.status === 'blocked') return { hasData: false } as const;
    const asOf = new Date();
    const utilization = getUtilization(asOf);
    const position = analyzeNetPosition(bankSummaries, statements, asOf, { allowUndatedBank: true });
    const netPosition = position.incomplete || moneyCurrency.code !== baseCurrency.code ? undefined : position.value;
    const paymentBehavior = getPaymentBehavior(12, asOf);
    return computeMonthlyFinancials(
      transactions,
      utilization.missingIds.length ? undefined : utilization.aggregate ?? undefined,
      hasCCData,
      netPosition,
      paymentBehavior?.fullPayRate ?? undefined,
      paymentBehavior?.onTimeRate ?? undefined,
    );
  }, [transactions, bankSummaries, hasCCData, getUtilization, statements, getPaymentBehavior, readiness, moneyCurrency.code, baseCurrency.code, today]);

  if (hasCCData && readiness.status === 'blocked') return <Card><CardContent className="space-y-2 p-4">
    <h3 className="text-sm font-semibold">Health Score</h3><p className="text-lg">Not available</p><MonetaryNotice readiness={readiness} />
  </CardContent></Card>;

  // No credit-card data → nothing for this card to say on the CC page.
  if (!hasCCData || !monthlyData.hasData) {
    return null;
  }

  const { score, scoreLabel, metrics, isPartial } = monthlyData;
  const scoreColor = score === null ? 'text-muted-foreground' : getHealthScoreColor(score);

  // Compact mode: KPI-style card.
  if (compact) {
    return (
      <Card>
        <CardContent className="p-4">
          <div className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wide">
            Health Score
          </div>
          <div className="text-2xl font-bold mt-1.5">
            <span className={scoreColor}>{score ?? 'Not available'}</span>
            {score !== null && <span className="text-sm text-muted-foreground font-normal">/100</span>}
          </div>
          <div className="flex items-center gap-2 mt-1.5 flex-wrap">
            {score !== null && <Badge variant={getHealthBadgeVariant(score)}>{scoreLabel}</Badge>}
            {isPartial && score !== null && (
              <span className="text-xs text-muted-foreground">partial score</span>
            )}
          </div>
          {score === null && <p className="mt-2 text-sm text-muted-foreground">Payment history cannot be established.</p>}
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <Activity className="w-4 h-4 text-primary" />
          Financial Health Score
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* Main Score */}
        <div className="text-center py-2">
          <div className={`${score === null ? 'text-lg' : 'text-4xl'} font-bold ${scoreColor}`}>{score ?? 'Score not available'}</div>
          {score !== null && <div className="text-sm text-muted-foreground">{scoreLabel}</div>}
          {score !== null && <Progress aria-label="Financial health score" value={score} className="h-2 mt-2" />}
          {score === null && <p className="mt-2 text-sm text-muted-foreground">Payment history cannot be established. Available factors are shown below.</p>}
          {isPartial && score !== null && (
            <p className="text-[10px] text-muted-foreground/70 mt-2 italic">
              Partial score — some factors unavailable
            </p>
          )}
        </div>

        <Separator />

        {/* Unified factor breakdown (Savings / Utilization / Net Position / Payments) */}
        <div className="space-y-3">
          {metrics.map((metric) => (
            <div key={metric.label} className="flex items-center justify-between">
              <div className="text-sm text-muted-foreground">{metric.label}</div>
              <div className="flex items-center gap-2">
                <Progress aria-label={`${metric.label} score`} value={metric.value} className="w-20 h-1.5" />
                <span className={`text-xs font-medium w-16 text-right ${
                  metric.statusType === 'good' ? 'text-success' :
                  metric.statusType === 'warning' ? 'text-warning' :
                  'text-destructive'
                }`}>
                  {metric.status}
                </span>
              </div>
            </div>
          ))}
        </div>

        {/* Weights Info */}
        <p className="text-xs text-muted-foreground pt-2 border-t">
          Weights: Savings 40% • Utilization 25% • Net Position 20% • Payments 15%
        </p>
      </CardContent>
    </Card>
  );
}
