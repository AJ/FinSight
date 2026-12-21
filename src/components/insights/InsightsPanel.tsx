'use client';

import { useEffect, useMemo, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { insightPeriodKey, useInsightsStore } from '@/lib/store/insightsStore';
import { useBudgetStore } from '@/lib/store/budgetStore';
import { buildInsightEvidence, isValidCardInsightPeriod, type InsightScope } from '@/lib/insights/evidence';
import { InsightCard } from './InsightCard';
import { Sparkles, RefreshCw, AlertCircle, CalendarClock, Loader2 } from 'lucide-react';
import { format, parseISO } from 'date-fns';
import { getCurrencyByCode } from '@/lib/parsers/currencyDetector';

export function InsightsPanel({ scope = 'all', endingMonth, months, renderPeriodControls }: {
  scope?: InsightScope; endingMonth?: Date; months?: number;
  renderPeriodControls?: (action: ReactNode, status: ReactNode) => ReactNode;
}) {
  const transactions = useTransactionStore((state) => state.transactions);
  const budgets = useBudgetStore(state => state.periods);
  const { llmProvider, llmServerUrl, llmModel, currency } = useSettingsStore();
  const { results, earlierCardResults, lastViewedCardPeriod, rememberCardPeriod,
    activeRequest, errors, generate, cancelGeneration } = useInsightsStore();
  const todayKey = format(new Date(), 'yyyy-MM-dd');
  const { evidence, invalidPeriod } = useMemo(() => {
    const today = new Date(`${todayKey}T12:00:00`);
    const invalidPeriod = scope === 'credit_card' && endingMonth !== undefined
      && !isValidCardInsightPeriod(endingMonth, months ?? 3, today);
    const evidence = invalidPeriod ? null : buildInsightEvidence({
      transactions, budgets, scope, currencyCode: currency.code, today, endingMonth, months,
    });
    return { evidence, invalidPeriod };
  }, [transactions, budgets, scope, currency.code, todayKey, endingMonth, months]);
  const identity = evidence?.identity;
  const periodKey = evidence ? insightPeriodKey(evidence) : null;
  const latest = results[scope];
  const saved = periodKey && latest && insightPeriodKey(latest.evidence) === periodKey ? latest
    : scope === 'credit_card' && periodKey ? earlierCardResults[periodKey] : undefined;
  const current = saved?.version === 1 && saved.identity === identity ? saved : null;
  const remembered = lastViewedCardPeriod
    ? latest && insightPeriodKey(latest.evidence) === lastViewedCardPeriod
      ? latest : earlierCardResults[lastViewedCardPeriod]
    : undefined;
  const prior = remembered ?? latest;
  const previousPeriod = scope === 'credit_card' && periodKey && !saved
    && prior?.version === 1 && insightPeriodKey(prior.evidence) !== periodKey ? prior : null;
  const shown = current ?? previousPeriod;
  // The first citation determines the insight type. Keep that finding first
  // even when the underlying totals were calculated in a different order.
  const findingsById = useMemo(() => new Map(shown?.evidence.findings.map(f => [f.id, f])), [shown]);
  const displayCurrency = getCurrencyByCode(shown?.evidence.currencyCode ?? currency.code) ?? currency;
  useEffect(() => {
    if (scope === 'credit_card' && current && periodKey && !evidence?.monetaryIssue) {
      rememberCardPeriod(periodKey);
    }
  }, [scope, current, periodKey, evidence?.monetaryIssue, rememberCardPeriod]);
  const busy = activeRequest !== null;
  const isGenerating = activeRequest?.scope === scope && activeRequest.identity === identity;
  const failure = errors[scope];
  const error = failure && failure.identity === identity ? failure.message : null;
  const busyNotice = activeRequest && !renderPeriodControls ? <div className="mb-4 space-y-2">
    <p role="status" className="text-sm text-muted-foreground">
      {activeRequest.scope === 'credit_card' ? 'Card insights' : 'Dashboard insights'} are still generating for {activeRequest.start} to {activeRequest.end}.
    </p>
    {activeRequest.scope === scope && <Button variant="outline" onClick={cancelGeneration}>Cancel generation</Button>}
  </div> : null;
  const scopeLabel = scope === 'all' ? 'All recorded spending' : 'Card spending';
  const dateLabel = evidence ? `${evidence.start} to ${evidence.end}` : 'No recorded dates';

  const handleGenerate = () => {
    if (evidence) void generate({
      evidence, provider: llmProvider, baseUrl: llmServerUrl, model: llmModel ?? undefined,
    });
  };
  const cardGenerating = activeRequest?.scope === 'credit_card';
  let actionLabel = 'Generate insights';
  if (cardGenerating) actionLabel = 'Cancel generation';
  else if (previousPeriod) actionLabel = 'Regenerate for selected period';
  else if (error && !shown) actionLabel = 'Try again';
  else if (saved) actionLabel = 'Regenerate insights';

  const periodStatus = activeRequest
    ? <p role="status" className="text-muted-foreground">
        {cardGenerating ? 'Card insights' : 'Dashboard insights'} are still generating for {activeRequest.start} to {activeRequest.end}.
      </p>
    : error ? <p role="alert" className="text-destructive">{error}</p>
    : evidence?.observedRows === 0 && !evidence.monetaryIssue
      ? <p role="status" className="text-muted-foreground">The selected period has no transactions.</p>
      : null;
  const withPeriodControls = (panel: ReactNode, notice?: ReactNode) => renderPeriodControls ? <>
    {renderPeriodControls(
      <Button type="button" variant={cardGenerating ? 'outline' : 'default'} className="h-11 w-full whitespace-normal"
        disabled={!cardGenerating && (busy || !evidence || Boolean(evidence.monetaryIssue) || evidence.observedRows === 0)}
        onClick={cardGenerating ? cancelGeneration : handleGenerate}>
        {actionLabel}
      </Button>,
      periodStatus,
    )}
    {notice}
    {panel}
  </> : panel;

  if (invalidPeriod) return withPeriodControls(
    <Card>
      <CardHeader><CardTitle>AI Spending Insights</CardTitle></CardHeader>
      <CardContent>{busyNotice}<p role="status" className="text-sm text-muted-foreground">
        Choose a valid past or current card spending period to generate insights.
      </p></CardContent>
    </Card>
  );

  // A valid empty result is not a connection/parsing failure or a reason to retry automatically.
  if (evidence?.monetaryIssue) return withPeriodControls(
    <Card>
      <CardHeader><CardTitle>AI Spending Insights</CardTitle></CardHeader>
      <CardContent>{busyNotice}<p role="status" className="text-sm text-muted-foreground">
        Insights unavailable for this view. {evidence.monetaryIssue}
      </p></CardContent>
    </Card>
  );
  if (!shown && !isGenerating && !error) {
    return withPeriodControls(
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Sparkles className="w-5 h-5" />
            AI Spending Insights
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className={renderPeriodControls ? 'space-y-2 text-sm' : 'text-center py-8'}>
            <p className={renderPeriodControls ? 'text-muted-foreground' : 'text-muted-foreground mb-4'}>
              {saved ? 'The recorded data changed. Generate insights for the updated records.'
                : evidence && scope === 'credit_card' ? 'No insights generated for this period.'
                : 'Generate insights from your recorded spending.'}
            </p>
            {!renderPeriodControls && <p className="text-sm text-muted-foreground mb-4">{scopeLabel} · {dateLabel}</p>}
            {evidence?.budgetNotice && <p role="status" className="text-sm text-muted-foreground mb-4">{evidence.budgetNotice}</p>}
            {evidence?.comparisonNotice && <p role="status" className="text-sm text-muted-foreground mb-4">{evidence.comparisonNotice}</p>}
            {busyNotice}
            {!renderPeriodControls && <Button onClick={handleGenerate} disabled={!evidence || busy}>
              <Sparkles className="w-4 h-4 mr-2" />
              Generate Insights
            </Button>}
            {!evidence && (
              <p className="text-sm text-muted-foreground mt-2">
                Import transactions first to generate insights
              </p>
            )}
          </div>
        </CardContent>
      </Card>
    );
  }

  // Loading state
  if (isGenerating && (scope === 'all' || !shown)) {
    return withPeriodControls(
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Sparkles className="w-5 h-5" />
            AI Spending Insights
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="text-center py-8">
            <Loader2 className="w-8 h-8 animate-spin mx-auto mb-4 text-muted-foreground" />
            {renderPeriodControls
              ? <p className="text-muted-foreground">Insights will appear here when generation finishes.</p>
              : <p role="status" className="text-muted-foreground">Analyzing your spending patterns...</p>}
            <p className="text-sm text-muted-foreground mt-2">{scopeLabel} · {dateLabel}</p>
            {!renderPeriodControls && <Button variant="outline" className="mt-4" onClick={cancelGeneration}>Cancel generation</Button>}
          </div>
          {/* Skeleton cards */}
          <div className="space-y-3 mt-4">
            {[1, 2, 3].map((i) => (
              <div
                key={i}
                className="h-20 bg-muted/50 rounded-lg animate-pulse"
              />
            ))}
          </div>
        </CardContent>
      </Card>
    );
  }

  // Error state without a valid prior result.
  if (error && !shown) {
    return withPeriodControls(
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Sparkles className="w-5 h-5" />
            AI Spending Insights
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className={renderPeriodControls ? 'text-sm' : 'text-center py-8'}>
            {renderPeriodControls ? <p className="text-muted-foreground">No insights generated for this period.</p> : <>
              <AlertCircle className="w-8 h-8 mx-auto mb-4 text-destructive" />
              <p role="alert" className="text-destructive mb-4">{error}</p>
            </>}
            {busyNotice}
            {!renderPeriodControls && <Button variant="outline" onClick={handleGenerate} disabled={busy}>
              <RefreshCw className="w-4 h-4 mr-2" />
              Try Again
            </Button>}
          </div>
        </CardContent>
      </Card>
    );
  }

  return withPeriodControls(
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
        <CardTitle className="flex items-center gap-2">
          <Sparkles className="w-5 h-5" />
          AI Spending Insights
        </CardTitle>
        {!renderPeriodControls && <Button variant="outline" size="sm" onClick={handleGenerate} disabled={busy} className="shrink-0">
          <RefreshCw className="w-4 h-4 mr-2" />
          {previousPeriod ? 'Regenerate for selected period' : 'Regenerate'}
        </Button>}
      </CardHeader>
      <CardContent>
        {busyNotice}
        {previousPeriod ? !renderPeriodControls && (
          <div role="status" className="mb-4 space-y-1 rounded-md border bg-muted/30 p-3 text-sm">
            <p className="font-medium">Insights are for {previousPeriod.evidence.start} to {previousPeriod.evidence.end}.</p>
            <p className="text-muted-foreground">You selected {dateLabel}. Regenerate to get insights for the selected period.</p>
          </div>
        ) : <p className="text-sm text-muted-foreground mb-4">{scopeLabel} · {dateLabel}</p>}
        {shown?.evidence.budgetNotice && <p role="status" className="text-sm text-muted-foreground mb-4">{shown.evidence.budgetNotice}</p>}
        {shown?.evidence.comparisonNotice && <p role="status" className="text-sm text-muted-foreground mb-4">{shown.evidence.comparisonNotice}</p>}
        {error && !renderPeriodControls && <p role="alert" className="text-sm text-destructive mb-4">{error}</p>}
        {shown?.insights.length === 0 && <p className="text-sm text-muted-foreground">The supplied records did not support additional insights.</p>}
        <div className="space-y-3">
          {shown?.insights.map((insight, index) => (
            <InsightCard key={insight.id} insight={insight} index={index}
              currency={displayCurrency}
              evidence={Array.from(new Set(insight.evidenceIds)).flatMap(id => findingsById.get(id) ?? [])} />
          ))}
        </div>
      </CardContent>
    </Card>,
    previousPeriod && <Alert role="status" className="border-warning/25 bg-warning/10">
      <CalendarClock aria-hidden="true" className="!text-warning" />
      <AlertTitle className="line-clamp-none">Showing insights from a different period</AlertTitle>
      <AlertDescription>
        <p>
          These insights cover {format(parseISO(previousPeriod.evidence.start), 'd MMM yyyy')} – {format(parseISO(previousPeriod.evidence.end), 'd MMM yyyy')}.
          {!busy && evidence?.observedRows !== 0 && <> Select <strong>Regenerate for selected period</strong> to update them.</>}
        </p>
      </AlertDescription>
    </Alert>
  );
}
