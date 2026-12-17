"use client";
import { useLocalCalendarDay } from '@/lib/useLocalCalendarDay';

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Percent, AlertTriangle, CheckCircle2, Info, ArrowDown, ArrowUp } from "lucide-react";
import { useCreditCardStore } from "@/lib/store/creditCardStore";
import { useSettingsStore } from "@/lib/store/settingsStore";
import { formatCurrency } from "@/lib/currencyFormatter";
import { formatUtilization, getUtilizationStatus } from "@/lib/creditCard/creditCardClassification";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

function CardBreakdownScroll({ children }: { children: ReactNode }) {
  const headingId = useId();
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState({ above: false, below: false });
  const updateIndicators = useCallback(() => {
    const element = viewport.current;
    if (!element) return;
    const next = { above: element.scrollTop > 1,
      below: element.scrollHeight - element.clientHeight - element.scrollTop > 1 };
    setMore(previous => previous.above === next.above && previous.below === next.below ? previous : next);
  }, []);
  useEffect(() => {
    updateIndicators();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updateIndicators);
    if (viewport.current) observer?.observe(viewport.current);
    if (content.current) observer?.observe(content.current);
    window.addEventListener('resize', updateIndicators);
    return () => { observer?.disconnect(); window.removeEventListener('resize', updateIndicators); };
  }, [children, updateIndicators]);
  const scrollable = more.above || more.below;
  return (
    <section className="space-y-3 pt-3 border-t">
      <h3 id={headingId} className="text-base font-semibold">Per Card</h3>
      <div ref={viewport} role="region" aria-labelledby={headingId} tabIndex={scrollable ? 0 : undefined}
        onScroll={updateIndicators}
        className="max-h-64 overflow-y-auto rounded-sm pr-2 [scrollbar-gutter:stable] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <div ref={content} className="space-y-3">{children}</div>
      </div>
      {scrollable && <p aria-hidden="true" className="flex items-center justify-center gap-1 text-sm text-muted-foreground">
        {more.above && <ArrowUp className="size-3.5" />}
        {more.above && more.below ? 'More cards above and below' : more.below ? 'More cards below' : 'More cards above'}
        {more.below && <ArrowDown className="size-3.5" />}
      </p>}
    </section>
  );
}

/**
 * Credit Utilization Card
 *
 * Shows recorded credit utilization, not a live issuer/credit-bureau balance.
 * Under 30% is considered good, under 10% is excellent.
 */
export function CreditUtilizationCard() {
  const getUtilization = useCreditCardStore((state) => state.getUtilization);
  const statements = useCreditCardStore(state => state.statements);
  const currency = useSettingsStore(state => state.currency);
  // Re-evaluate the cutoff at midnight without treating midnight as the current instant.
  useLocalCalendarDay();
  if (statements.length === 0) return null;

  const utilization = getUtilization();
  const { aggregate, perCard } = utilization;
  const status = aggregate === null ? null : getUtilizationStatus(aggregate);
  const StatusIcon = status?.tier === "fair" || status?.tier === "poor" ? AlertTriangle : CheckCircle2;

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <Percent className="w-4 h-4 text-primary" />
          Recorded Credit Utilization
          <TooltipProvider><Tooltip><TooltipTrigger asChild>
            <button type="button" aria-label="About recorded utilization" className="text-muted-foreground rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <Info className="h-4 w-4" />
            </button>
          </TooltipTrigger><TooltipContent>
            Overall utilization divides total recorded outstanding by the combined credit limit of eligible cards. Older statements remain included; this is not live utilization. Paid statements contribute zero outstanding and retain their credit limit.
          </TooltipContent></Tooltip></TooltipProvider>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* Aggregate utilization */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-sm text-muted-foreground">Overall</span>
            {status && <div className={`flex items-center gap-1 ${status.textColor}`}>
              <StatusIcon className="w-4 h-4" />
              <span className="text-sm font-medium">{status.label}</span>
            </div>}
          </div>

          <div className="space-y-1">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-sm tabular-nums">
              <span className="shrink-0">{aggregate === null ? 'Utilization cannot be calculated' : formatUtilization(aggregate)}</span>
              <span className="ml-auto text-right text-muted-foreground">
                {aggregate !== null && utilization.totalDue !== null && utilization.totalLimit !== null && `${formatCurrency(utilization.totalDue, currency)} / ${formatCurrency(utilization.totalLimit, currency)}`}
              </span>
            </div>
            {aggregate !== null && <Progress aria-label="Overall credit utilization" aria-valuetext={formatUtilization(aggregate)} value={aggregate * 100} className="h-2" />}
            {perCard.size === 0 && <p className="text-sm text-muted-foreground">All saved card statements are future-dated.</p>}
            {utilization.identityUnavailable && <p className="text-sm text-muted-foreground">Combined utilization unavailable — some saved statements have invalid card identification. Individual statement values are shown below.</p>}
            {utilization.missingIds.length > 0 && <p className="text-sm text-muted-foreground">Based on {utilization.eligibleCount} of {utilization.perCard.size} cards; incomplete.</p>}
          </div>
        </div>

        {/* Per-card breakdown */}
        {(perCard.size > 1 || utilization.identityUnavailable || utilization.missingIds.length > 0) && (
          <CardBreakdownScroll>
            {Array.from(perCard, ([key, cardUtil]) => {
              // The calculation has already sanitized both parts of the saved identity.
              const label = cardUtil.lastFour === 'Identity unavailable'
                ? `${cardUtil.issuer} · ${cardUtil.lastFour}`
                : `${cardUtil.issuer} ****${cardUtil.lastFour}`;
              const cardStatus = cardUtil.utilization === null ? null : getUtilizationStatus(cardUtil.utilization);

              return (
                <div key={key} role="group" aria-label={`Recorded utilization for ${label}`} className="space-y-1">
                  <p className="truncate text-sm font-medium">
                    {label}
                  </p>
                  <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-sm tabular-nums">
                    <span className={`shrink-0 ${cardStatus?.textColor ?? 'text-muted-foreground'}`}>
                      {cardUtil.utilization === null ? 'Unavailable' : formatUtilization(cardUtil.utilization)}
                    </span>
                    <span className="ml-auto text-right text-muted-foreground">
                      {cardUtil.totalDue === null ? 'Unavailable' : formatCurrency(cardUtil.totalDue, currency)} / {cardUtil.creditLimit === null ? 'Unavailable' : formatCurrency(cardUtil.creditLimit, currency)}
                    </span>
                  </div>
                  {cardUtil.utilization !== null && <Progress aria-label={`Credit utilization for ${label}`} aria-valuetext={formatUtilization(cardUtil.utilization)} value={cardUtil.utilization * 100} className="h-2" />}
                  {cardUtil.reason && <p className="text-sm text-muted-foreground">{cardUtil.reason}</p>}
                </div>
              );
            })}
          </CardBreakdownScroll>
        )}
      </CardContent>
    </Card>
  );
}
