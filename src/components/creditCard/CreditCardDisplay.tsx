"use client";
import { mostRecentPerCard } from '@/lib/analytics';
import { cardStatementKey, identityText } from '@/lib/statements/identity';

import { useState, useId } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ChevronDown, ChevronUp, Check } from "lucide-react";
import { useCreditCardStore } from "@/lib/store/creditCardStore";
import { useSettingsStore } from "@/lib/store/settingsStore";
import { formatCurrency } from "@/lib/currencyFormatter";
import { getAPRForIssuer } from "@/lib/creditCard/constants";
import { getDaysUntilDue, getDueDateColorClass, getDueDateText, getCardBorderClass } from "@/lib/creditCard/dueDateUrgency";
import { CreditCardStatement } from "@/types/creditCard";
import { readStatementDate, statementDateEvidence, describeDateEvidence } from "@/lib/statements/statementDates";
import { useLocalCalendarDay } from '@/lib/useLocalCalendarDay';

interface CreditCardDisplayProps {
  cardIssuer: string;
  cardLastFour: string;
  statement: CreditCardStatement;
}

function formatPeriod(start: Date | null, end: Date | null): string {
  const startStr = start ? new Intl.DateTimeFormat("en-IN", {
    month: "short",
    day: "numeric",
  }).format(start) : 'Period start not available';
  const endStr = end ? new Intl.DateTimeFormat("en-IN", {
    month: "short",
    day: "numeric",
  }).format(end) : 'Period end not available';
  return `${startStr} – ${endStr}`;
}

function formatDate(date: Date): string {
  return new Intl.DateTimeFormat("en-IN", {
    month: "short",
    day: "numeric",
  }).format(date);
}

export function CreditCardDisplay({
  cardIssuer,
  cardLastFour,
  statement,
}: CreditCardDisplayProps) {
  const [isOpen, setIsOpen] = useState(false);
  const detailsId = useId();
  const currency = useSettingsStore((state) => state.currency);
  const markStatementPaid = useCreditCardStore((state) => state.markStatementPaid);

  const dueDate = readStatementDate(statement.paymentDueDate);
  const today = useLocalCalendarDay();
  const daysUntilDue = dueDate ? getDaysUntilDue(dueDate, today) : null;
  const isPaid = statement.isPaid;
  const noBalanceDue = statement.totalDue === 0;
  const formattedDate = dueDate ? formatDate(dueDate) : '';

  const dueDateColor = noBalanceDue ? 'text-success' : daysUntilDue === null ? 'text-muted-foreground' : getDueDateColorClass(isPaid, daysUntilDue);
  const dueDateText = isPaid ? 'Paid' : noBalanceDue ? 'No balance due' : daysUntilDue === null ? 'Due date not available' : getDueDateText(daysUntilDue, isPaid, formattedDate);
  const cardBorderClass = noBalanceDue || daysUntilDue === null ? '' : getCardBorderClass(isPaid, daysUntilDue);

  // APR display
  const apr = getAPRForIssuer(cardIssuer, statement.apr);
  const aprAssumed = statement.apr !== apr;
  const aprDisplay = `${(apr * 100).toFixed(1)}% p.a.${aprAssumed ? ' (assumed)' : ''}`;

  // A partial points history does not establish a closing balance. Zero is a reported value.
  const points = statement.rewardPoints?.closingBalance;
  const reward = points != null
    ? { label: 'Rewards', value: `${points.toLocaleString()} pts` }
    : statement.cashbackEarned != null
      ? { label: 'Cashback', value: formatCurrency(statement.cashbackEarned, currency) }
      : { label: 'Rewards', value: 'Not available' };
  const issuer = identityText(cardIssuer);
  const suffix = identityText(cardLastFour);

  const handleMarkPaid = () => {
    markStatementPaid(statement.id, new Date(), statement.totalDue ?? undefined);
  };

  return (
    <Card
      className={cardBorderClass}
    >
      <CardContent className="p-4">
        <p className="text-sm text-muted-foreground mb-2">{describeDateEvidence(statementDateEvidence(statement))}</p>
        {/* Header: Bank, Card Name, Last 4 */}
        <div
          className="flex justify-between items-start mb-3"
        >
          <div>
            <div className="text-sm font-semibold">{issuer}</div>
            {statement.cardHolder && (
              <div className="text-xs text-muted-foreground">{identityText(statement.cardHolder)}</div>
            )}
          </div>
          <div className="text-xs text-muted-foreground font-mono">
            ●●●● {suffix}
          </div>
        </div>

        {/* Main: Amount Due and Due Date */}
        <div
          className="flex justify-between items-end mb-3 pb-3 border-b border-border"
        >
          <div>
            <div className="text-[10px] text-muted-foreground uppercase tracking-wide">
              Amount Due
            </div>
            <div className="text-xl font-bold">
              {isPaid ? (
                <span className="text-success line-through">
                  {formatCurrency(statement.totalDue, currency)}
                </span>
              ) : (
                formatCurrency(statement.totalDue, currency)
              )}
            </div>
          </div>
          <div className="text-right">
            <div className="text-[10px] text-muted-foreground">Due Date</div>
            <div className={`text-sm font-semibold ${dueDateColor}`}>
              {dueDateText}
            </div>
          </div>
        </div>

        {/* Footer: Min Payment, Credit Limit */}
        <div
          className="flex justify-between text-xs text-muted-foreground mb-2"
        >
          <div>Min: {formatCurrency(statement.minimumDue, currency)}</div>
          <div>Limit: {formatCurrency(statement.creditLimit, currency)}</div>
        </div>

        {/* Mark as Paid button - only show if not paid and has due amount */}
        {!isPaid && (statement.totalDue === null || statement.totalDue > 0) && (
          <div className="flex justify-end">
            <Button
              size="sm"
              variant="outline"
              className="h-7 px-2 text-xs"
              onClick={handleMarkPaid}
            >
              <Check className="w-3 h-3 mr-1" />
              Mark Paid
            </Button>
          </div>
        )}

        {/* Expanded Details */}
        {isOpen && (
          <div
            id={detailsId}
            className="mt-3 pt-3 border-t border-border grid grid-cols-3 gap-3"
          >
            <div>
              <div className="text-[10px] text-muted-foreground uppercase">APR</div>
              <div className="text-sm font-semibold">{aprDisplay}</div>
            </div>
            <div>
              <div className="text-[10px] text-muted-foreground uppercase">
                {reward.label}
              </div>
              <div className="text-sm font-semibold">{reward.value}</div>
            </div>
            <div>
              <div className="text-[10px] text-muted-foreground uppercase">Stmt Period</div>
              <div className="text-sm font-semibold">
                {formatPeriod(
                  readStatementDate(statement.statementPeriod.start),
                  readStatementDate(statement.statementPeriod.end)
                )}
              </div>
            </div>
          </div>
        )}

        <Button
          type="button"
          variant="ghost"
          className="mt-2 min-h-11 w-full gap-2"
          aria-expanded={isOpen}
          aria-controls={isOpen ? detailsId : undefined}
          aria-label={`${isOpen ? 'Hide' : 'Show'} details for ${issuer} ${suffix}`}
          onClick={() => setIsOpen(open => !open)}
        >
          {isOpen ? 'Hide details' : 'View details'}
          {isOpen ? (
            <ChevronUp className="w-4 h-4 text-muted-foreground" />
          ) : (
            <ChevronDown className="w-4 h-4 text-muted-foreground" />
          )}
        </Button>
      </CardContent>
    </Card>
  );
}

/**
 * Cards Grid - displays all credit cards in a responsive grid
 */
export function CreditCardsGrid() {
  const statements = useCreditCardStore(state => state.statements);
  useLocalCalendarDay();
  if (!statements.length) return null;
  const current = mostRecentPerCard(statements, new Date());
  if (!current.length) {
    return <p className="text-sm text-muted-foreground">All saved card statements are future-dated.</p>;
  }

  return (
    <div className="grid auto-rows-min grid-cols-[repeat(auto-fit,minmax(min(100%,18rem),1fr))] items-start gap-4">
      {current.map(statement => (
        <CreditCardDisplay
          key={cardStatementKey(statement)}
          cardIssuer={statement.cardIssuer}
          cardLastFour={statement.cardLastFour}
          statement={statement}
        />
      ))}
    </div>
  );
}
