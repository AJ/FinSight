"use client";
import { identityText } from '@/lib/statements/identity';

import { useLocalCalendarDay } from '@/lib/useLocalCalendarDay';
import { useMemo } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Wallet } from "lucide-react";
import { useCreditCardStore } from "@/lib/store/creditCardStore";
import { useSettingsStore } from "@/lib/store/settingsStore";
import { formatCurrency } from "@/lib/currencyFormatter";

/**
 * Cashback Summary Card
 *
 * Shows cashback earned across all cards with per-card breakdown.
 */
export function CashbackSummaryCard() {
  const cardState = useCreditCardStore();
  const currency = useSettingsStore((state) => state.currency);

  const today = useLocalCalendarDay();
  const analysis = useMemo(() => today ? cardState.getCashbackAnalysis() : null, [cardState, today]);
  if (!analysis) return null;

  const hasCashback = analysis.byCard.length > 0;

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <Wallet className="w-4 h-4 text-success" />
          Cashback Earned
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 [overflow-wrap:anywhere]">
        {analysis.excludedFutureCount > 0 && <p className="text-sm text-muted-foreground">
          Excluded {analysis.excludedFutureCount} future-dated statement{analysis.excludedFutureCount === 1 ? '' : 's'}.
        </p>}
        {analysis.coverage.missingIds.length > 0 && <p className="text-sm text-muted-foreground">
          Incomplete cashback total — amount missing for {analysis.coverage.missingIds.length} statement(s).</p>}
        {analysis.byCard.flatMap(card => card.cashbackByPeriod.filter(period => period.period === 'Date unknown')
          .map(period => <p key={card.identityKey ?? `${card.cardIssuer}-${card.cardLastFour}`} className="text-sm text-muted-foreground">
            {identityText(card.cardIssuer)} ****{identityText(card.cardLastFour)}: {formatCurrency(period.cashback, currency)} cashback has no known statement period.
          </p>))}
        {hasCashback ? (
          <>
            {/* Total */}
            <div className="p-3 bg-muted/50 rounded-lg border border-border">
              <div className="text-sm text-muted-foreground">{analysis.coverage.missingIds.length ? 'Known cashback subtotal' : 'Total Cashback'}</div>
              <div className={`font-mono text-2xl font-bold ${analysis.totalCashbackAllCards === null ? 'text-muted-foreground' : 'text-success'}`}>
                {formatCurrency(analysis.totalCashbackAllCards, currency)}
              </div>
            </div>

            {/* Per-card breakdown */}
            <div className="space-y-2">
              {analysis.byCard
                .sort((a, b) => (b.totalCashback ?? -Infinity) - (a.totalCashback ?? -Infinity))
                .map((card) => (
                  <div
                    key={card.identityKey ?? `${card.cardIssuer}-${card.cardLastFour}`}
                    className="flex flex-wrap items-center justify-between gap-2 p-2 bg-muted/30 rounded-lg"
                  >
                    <div className="space-y-0.5">
                      <div className="text-sm font-medium">
                        {identityText(card.cardIssuer)} ****{identityText(card.cardLastFour)}
                      </div>
                    </div>
                    <div className="text-right">
                      <div className={`font-mono text-sm font-semibold ${card.totalCashback === null ? 'text-muted-foreground' : 'text-success'}`}>
                        {formatCurrency(card.totalCashback, currency)}
                      </div>
                      {card.coverage.missingIds.length > 0 && <p className="text-sm text-muted-foreground">
                        {card.coverage.knownCount} of {card.coverage.totalCount} statements report cashback.</p>}
                      {card.cashbackByPeriod.length > 1 && (
                        <div className="text-xs text-muted-foreground">
                          {card.cashbackByPeriod.length} periods
                        </div>
                      )}
                    </div>
                  </div>
                ))}
            </div>
          </>
        ) : (
          /* Empty state */
          <div className="flex flex-col items-center justify-center py-8 text-center">
            <Wallet className="w-10 h-10 text-muted-foreground mb-3" />
            <div className="text-sm font-medium">No Cashback Data</div>
            <div className="text-xs text-muted-foreground mt-1 max-w-[250px]">
              Cashback will appear here when detected in your credit card statements.
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
