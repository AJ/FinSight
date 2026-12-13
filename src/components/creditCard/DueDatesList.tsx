"use client";
import { identityText } from '@/lib/statements/identity';

import { useMemo } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Calendar, AlertTriangle, Clock, CheckCircle2, Check, Landmark } from "lucide-react";
import { useCreditCardStore } from "@/lib/store/creditCardStore";
import { useSettingsStore } from "@/lib/store/settingsStore";
import { formatCurrency } from "@/lib/currencyFormatter";
import { format } from "date-fns";
import { useLocalCalendarDay } from '@/lib/useLocalCalendarDay';
import {
  getCompactUrgencyInfo,
  classifyUrgency,
} from "@/lib/creditCard/dueDateUrgency";

interface DueDateItemWithStatement {
  cardIssuer: string;
  cardLastFour: string;
  dueDate: Date | null;
  totalDue: number | null;
  minimumDue: number | null;
  daysUntilDue: number | null;
  isOverdue: boolean;
  statementId?: string;
}

interface DueDatesListProps {
  /** Compact mode shows only the most urgent payment */
  compact?: boolean;
}

/**
 * Due Dates List
 *
 * Shows upcoming credit card payment due dates sorted by urgency.
 * Helps users plan payments and avoid late fees.
 *
 * In compact mode, shows only the most urgent payment as a KPI card.
 */
export function DueDatesList({ compact = false }: DueDatesListProps) {
  const cardState = useCreditCardStore();
  const today = useLocalCalendarDay();
  const markStatementPaid = useCreditCardStore((state) => state.markStatementPaid);
  const currency = useSettingsStore((state) => state.currency);

  const dueDates = useMemo(() => {
    const dates = cardState.getDueDates(today);
    // Enhance with statement ID for marking as paid
    return dates.map((item): DueDateItemWithStatement => {
      const recent = cardState.getMostRecentStatement(item.cardIssuer, item.cardLastFour, item.statementId);
      return {
        ...item,
        statementId: recent?.id,
      };
    });
  }, [cardState, today]);

  // Handle compact mode first - show "All caught up!" if no due dates
  if (compact) {
    const relevantDueDates = dueDates;

    const mostUrgent = relevantDueDates[0];

    // If no relevant due dates, show a "all caught up" message
    if (!mostUrgent) {
      return (
        <Card>
          <CardContent className="p-4">
            <div className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wide">
              Next Payment Due
            </div>
            <div className="text-2xl font-bold mt-1.5 text-success">
              All caught up!
            </div>
            <div className="text-xs text-muted-foreground mt-1">
              No upcoming payments
            </div>
          </CardContent>
        </Card>
      );
    }

    const dueDate = mostUrgent.dueDate;

    const urgency = getCompactUrgencyInfo(mostUrgent, dueDate ? format(dueDate, "MMM d") : '');

    return (
      <Card>
        <CardContent className="p-4">
          <div className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wide">
            Next Payment Due
          </div>
          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <div className="flex min-w-0 items-center gap-2">
              <Landmark className="size-5 shrink-0 text-primary" aria-hidden="true" />
              <p className="min-w-0 break-words text-base font-semibold text-foreground">
                {identityText(mostUrgent.cardIssuer)}
              </p>
            </div>
            <p className="ml-auto text-right text-2xl font-bold tabular-nums">{formatCurrency(mostUrgent.totalDue, currency)}</p>
          </div>
          <div className="mt-1.5 space-y-1 text-xs">
            <p className="text-muted-foreground">
              {mostUrgent.isOverdue && dueDate
                ? `${format(dueDate, 'MMM d')} · Due date passed`
                : urgency.text}
            </p>
            {mostUrgent.isOverdue && <p className="text-amber-600 dark:text-amber-400/80">
              Payment not confirmed
            </p>}
          </div>
          {dueDates.some(item => item.dueDate === null) && mostUrgent.dueDate !== null && (
            <p className="text-sm text-muted-foreground mt-2">Other unpaid card statements have no due date.</p>
          )}
        </CardContent>
      </Card>
    );
  }

  // Show empty state when no due dates
  if (dueDates.length === 0) {
    return (
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <Calendar className="w-4 h-4 text-primary" />
            Payment Due Dates
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="flex flex-col items-center justify-center py-4 text-center">
            <CheckCircle2 className="w-6 h-6 text-success mb-2" />
            <p className="text-sm font-medium text-muted-foreground">
              No upcoming payments
            </p>
            <p className="text-xs text-muted-foreground">
              All statements are up to date
            </p>
          </div>
        </CardContent>
      </Card>
    );
  }

  // Get status for a due date
  const getStatus = (item: DueDateItemWithStatement): {
    icon: React.ReactNode;
    label: string;
    className: string;
  } => {
    if (item.daysUntilDue === null) return { icon: <Calendar className="w-3 h-3" />,
      label: 'Due date not available', className: 'text-muted-foreground' };
    const urgency = classifyUrgency(item.daysUntilDue, item.isOverdue);
    const icon = urgency.level === 'overdue' || urgency.level === 'today'
      ? <AlertTriangle className="w-3 h-3" />
      : urgency.level === 'urgent' || urgency.level === 'soon'
        ? <Clock className="w-3 h-3" />
        : <CheckCircle2 className="w-3 h-3" />;
    return { icon, label: urgency.label, className: urgency.textClass };
  };

  const handleMarkPaid = (item: DueDateItemWithStatement) => {
    if (item.statementId) {
      markStatementPaid(item.statementId, new Date(), item.totalDue ?? undefined);
    }
  };

  return (
    <Card className="@container">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <Calendar className="w-4 h-4 text-primary" />
          Payment Due Dates
        </CardTitle>
      </CardHeader>
      <TooltipProvider>
      <CardContent className="space-y-3">
        {dueDates.map((item) => {
          const status = getStatus(item);
          const dueDate = item.dueDate;
          const cardKey = item.statementId ?? `${item.cardIssuer}-${item.cardLastFour}`;

          return (
            <div
              key={cardKey}
              className="grid grid-cols-[minmax(0,1fr)_fit-content(45%)] items-start gap-x-3 gap-y-1 rounded-lg bg-muted/10 p-3 hover:bg-muted/20 @min-[30rem]:grid-cols-[minmax(0,1fr)_auto_auto]"
            >
              <div className="col-start-1 row-start-1 min-w-0 break-words text-sm font-medium">
                {identityText(item.cardIssuer)} ****{identityText(item.cardLastFour)}
              </div>
              <div className={`col-start-2 row-start-1 min-w-0 break-words text-right font-mono text-sm font-semibold ${status.className}`}>
                {formatCurrency(item.totalDue, currency)}
              </div>
              {/* On narrow cards, date and status align with the minimum and Paid on separate rows. */}
              <div className="contents @min-[30rem]:col-start-1 @min-[30rem]:row-start-2 @min-[30rem]:flex @min-[30rem]:flex-wrap @min-[30rem]:items-center @min-[30rem]:gap-x-3 @min-[30rem]:gap-y-1">
                <span className="col-start-1 row-start-2 text-xs text-muted-foreground">
                  {dueDate ? `Due: ${format(dueDate, "MMM dd, yyyy")}` : 'Due date not available'}
                </span>
                {item.isOverdue ? (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button type="button" className="col-start-1 row-start-3 inline-flex items-center gap-1 justify-self-start self-center text-left text-xs text-amber-600 dark:text-amber-400 cursor-help"
                        aria-label="Due date passed — payment not confirmed">
                        <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
                        Due date passed
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>Payment not confirmed. Check whether payment was made before marking this statement as paid.</TooltipContent>
                  </Tooltip>
                ) : item.daysUntilDue !== null && (
                  <span className={`col-start-1 row-start-3 inline-flex items-center gap-1 justify-self-start self-center text-xs ${status.className}`}>
                    {status.icon}{status.label}
                  </span>
                )}
              </div>
              <div className="col-start-2 row-start-2 min-w-0 break-words text-right text-xs text-muted-foreground">
                Min: {formatCurrency(item.minimumDue, currency)}
              </div>
              {item.statementId && (
                <Button
                  size="sm"
                  variant="outline"
                  className="col-start-2 row-start-3 h-7 justify-self-end px-2 text-xs @min-[30rem]:col-start-3 @min-[30rem]:row-start-1 @min-[30rem]:row-end-3"
                  onClick={() => handleMarkPaid(item)}
                >
                  <Check className="size-3" aria-hidden="true" />
                  Paid
                </Button>
              )}
            </div>
          );
        })}
      </CardContent>
      </TooltipProvider>
    </Card>
  );
}
