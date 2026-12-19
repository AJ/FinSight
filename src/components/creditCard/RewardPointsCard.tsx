"use client";
import { identityText } from '@/lib/statements/identity';

import { Button } from "@/components/ui/button";
import { useMemo, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  Gift,
  AlertTriangle,
  TrendingUp,
  Clock,
} from "lucide-react";
import { useCreditCardStore } from "@/lib/store/creditCardStore";
import { format } from "date-fns";
import { formatPoints } from "@/lib/creditCard/rewardFormatting";
import { describeDateEvidence } from "@/lib/statements/statementDates";
import { useLocalCalendarDay } from '@/lib/useLocalCalendarDay';
import { rewardExpiryLabel } from '@/lib/creditCard/rewardDetails';

/**
 * Reward Points Card
 *
 * Shows reward points balance and activity across all cards.
 * Highlights points expiring soon.
 */
export function RewardPointsCard() {
  const cardState = useCreditCardStore();
  const [expanded, setExpanded] = useState(false);

  const today = useLocalCalendarDay();
  const analysis = useMemo(() => today ? cardState.getRewardPointsAnalysis() : null, [cardState, today]);
  if (!analysis) return null;

  const hasPoints = analysis.byCard.length > 0;
  const hasExpiringSoon = analysis.expiringSoon.length > 0;

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          <Gift className="w-4 h-4 text-primary" />
          Reward Points
          {hasExpiringSoon && (
            <Badge variant="destructive" className="ml-auto text-xs">
              <AlertTriangle className="w-3 h-3 mr-1" />
              {analysis.expiringSoon.length} expiring
            </Badge>
          )}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 [overflow-wrap:anywhere]">
        {analysis.excludedFutureCount > 0 && <p className="text-sm text-muted-foreground">
          Excluded {analysis.excludedFutureCount} future-dated statement{analysis.excludedFutureCount === 1 ? '' : 's'}.
        </p>}
        {analysis.identityUnavailable && <p className="text-sm text-muted-foreground">Combined points balance unavailable — some saved statements have invalid card identification. Individual statement balances remain below.</p>}
        {analysis.coverage.missingIds.length > 0 && <p className="text-sm text-muted-foreground">
          Incomplete points balance — {analysis.coverage.missingIds.join(', ')}: balance unavailable.</p>}
        {hasPoints ? (
          <>
            {/* Total points and value */}
            <div className="grid grid-cols-1 gap-3">
              <div className="p-3 bg-muted/50 rounded-lg border border-border">
                <div className="text-xs text-muted-foreground">Reported points balance{analysis.coverage.missingIds.length ? ' — known subtotal' : ''}</div>
                <div className="font-mono text-xl font-bold text-primary">
                  {analysis.totalPointsAllCards === null ? 'Points balance unavailable' : formatPoints(analysis.totalPointsAllCards)}
                </div>
              </div>
            </div>

            {/* Expiring soon alerts */}
            {hasExpiringSoon && (
              <section aria-label="Points Expiring Soon" className="p-3 bg-destructive/10 rounded-lg border border-destructive/30">
                <div className="flex items-center gap-2 text-sm font-medium text-destructive mb-2">
                  <AlertTriangle className="w-4 h-4" />
                  Points Expiring Soon
                </div>
                <div className="space-y-2">
                  {(expanded ? analysis.expiringSoon : analysis.expiringSoon.slice(0, 3)).map((item, idx) => (
                    <div
                      key={idx}
                      className="flex flex-wrap items-center justify-between gap-2 text-sm"
                    >
                      <div className="min-w-0 break-words text-muted-foreground">
                        {identityText(item.cardIssuer)} ****{identityText(item.cardLastFour)}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono font-medium text-destructive">
                          {formatPoints(item.points)} pts
                        </span>
                        <span className="text-xs text-muted-foreground flex items-center gap-1">
                          <Clock className="w-3 h-3" />
                          {format(item.expiryDate, "MMM dd")}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
                {analysis.expiringSoon.length > 3 && (
                  <Button type="button" variant="outline" size="sm" className="mt-2" aria-expanded={expanded}
                    onClick={() => setExpanded(value => !value)}>
                    {expanded ? 'Show less' : `Show ${analysis.expiringSoon.length - 3} more`}
                  </Button>
                )}
              </section>
            )}

            {/* Per-card breakdown */}
            <div className="space-y-2">
              {analysis.byCard
                .sort((a, b) => (b.currentBalance ?? -Infinity) - (a.currentBalance ?? -Infinity))
                .map((card) => (
                  <div
                    key={card.identityKey ?? `${card.cardIssuer}-${card.cardLastFour}`}
                    className="p-3 bg-muted/30 rounded-lg"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                      <div className="min-w-0 flex-1 basis-40 break-words text-sm font-medium">
                        {identityText(card.cardIssuer)} ****{identityText(card.cardLastFour)}
                      </div>
                      <div className="ml-auto text-right">
                        <div className="font-mono text-sm font-bold text-primary">
                          {card.currentBalance === null ? 'Points balance unavailable' : `${formatPoints(card.currentBalance)} pts`}
                        </div>
                      </div>
                    </div>

                    {card.snapshotConflict ? (
                      <p className="text-sm text-warning">The latest statements disagree about rewards. The balance and expiry alerts for this card are unavailable.</p>
                    ) : (card.evidence.basis !== 'statement_date' || card.ambiguous) && (
                      <p className="text-sm text-muted-foreground">
                        Points snapshot: {describeDateEvidence(card.evidence)}{card.ambiguous ? ' — ordering ambiguous; best effort' : ''}
                      </p>
                    )}
                    <p className="mb-1 text-xs font-medium">Activity across saved statements</p>
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                      <div className="flex items-center gap-1">
                        <TrendingUp className="w-3 h-3 text-success" />
                        <span>{card.totalEarned === null ? 'Earned points unavailable' : `+${formatPoints(card.totalEarned)} earned`}</span>
                      </div>
                        <div className="flex items-center gap-1">
                          <Gift className="w-3 h-3 text-primary" />
                          <span>{card.totalRedeemed === null ? 'Redeemed points unavailable' : `-${formatPoints(card.totalRedeemed)} redeemed`}</span>
                        </div>
                        {(card.totalExpired !== null || card.reportedDetails?.changes == null) && <div className={`flex items-center gap-1 ${card.totalExpired !== null && card.totalExpired > 0 ? 'text-destructive' : ''}`}>
                          <AlertTriangle className="w-3 h-3" />
                          <span>{card.totalExpired === null ? 'Expired points unavailable' : `-${formatPoints(card.totalExpired)} expired`}</span>
                        </div>}
                    </div>
                    {(card.earnedCoverage.missingIds.length > 0 || card.redeemedCoverage.missingIds.length > 0
                      || ((card.totalExpired !== null || card.reportedDetails?.changes == null) && card.expiredCoverage.missingIds.length > 0)) &&
                      <p className="text-sm text-muted-foreground">Points activity incomplete: earned known in {card.earnedCoverage.knownCount}/{card.earnedCoverage.totalCount}, redeemed in {card.redeemedCoverage.knownCount}/{card.redeemedCoverage.totalCount}
                        {(card.totalExpired !== null || card.reportedDetails?.changes == null) ? `, expired in ${card.expiredCoverage.knownCount}/${card.expiredCoverage.totalCount}` : ''} statements.</p>}
                    {(card.reportedDetails?.changes != null || card.reportedDetails?.expiry != null) && (
                      <div className="mt-3 space-y-3 border-t border-border pt-3">
                        <p className="text-xs text-muted-foreground">
                          Latest statement{card.reportedStatementDate ? ` · ${format(card.reportedStatementDate, 'dd MMM yyyy')}` : ' · date not reported'}
                        </p>
                        {card.reportedDetails.changes != null && <section className="space-y-1.5" aria-label="Other points changes">
                          <h4 className="text-sm font-medium">Other points changes</h4>
                          {card.reportedDetails.changes.length === 0 && <p className="text-xs text-muted-foreground">No other points changes reported.</p>}
                          {card.reportedDetails.changes.map((change, index) => <div key={index} className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 text-xs">
                            <span className="min-w-0 flex-1 basis-32 break-words text-muted-foreground" title={change.label}>
                              {change.label}
                            </span>
                            <span className="ml-auto max-w-full break-words font-mono tabular-nums">{formatPoints(change.points)} pts</span>
                          </div>)}
                        </section>}
                        {card.reportedDetails.expiry != null && <section className="space-y-1.5" aria-label="Reported points expiry">
                          <h4 className="text-sm font-medium">Reported points expiry</h4>
                          {card.reportedDetails.expiry.length === 0 && <p className="text-xs text-muted-foreground">No points expiring reported.</p>}
                          {card.reportedDetails.expiry.map((entry, index) => <div key={index} className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 text-xs">
                            <span className="min-w-0 flex-1 basis-32 break-words text-muted-foreground" title={entry.label}>{rewardExpiryLabel(entry)}</span>
                            <span className="ml-auto max-w-full break-words font-mono tabular-nums">{entry.points === null ? 'Not reported' : `${formatPoints(entry.points)} pts`}</span>
                          </div>)}
                          {card.reportedDetails.expiry.some(entry => entry.days !== null) &&
                            <p className="text-xs text-muted-foreground">Time windows are as reported in this statement; quantities are not combined.</p>}
                        </section>}
                      </div>
                    )}
                    {!card.snapshotConflict && !card.expiryKnown && <p className="text-sm text-muted-foreground">Expiry information not reported.</p>}

                  </div>
                ))}
            </div>
          </>
        ) : (
          /* Empty state */
          <div className="flex flex-col items-center justify-center py-8 text-center">
            <Gift className="w-10 h-10 text-muted-foreground mb-3" />
            <div className="text-sm font-medium">No Reward Points Data</div>
            <div className="text-xs text-muted-foreground mt-1 max-w-[250px]">
              Reward points will appear here when detected in your credit card statements.
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
