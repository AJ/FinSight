"use client";
import { identityText } from '@/lib/statements/identity';

import { useId, useMemo, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  FileText,
  Check,
  Clock,
  ChevronDown,
  ChevronUp,
  History,
} from "lucide-react";
import { useCreditCardStore } from "@/lib/store/creditCardStore";
import { useSettingsStore } from "@/lib/store/settingsStore";
import { formatCurrency } from "@/lib/currencyFormatter";
import { format } from "date-fns";
import { groupStatementsByCard } from "@/lib/creditCard/statementGrouping";
import { readStatementDate, statementDateEvidence, describeDateEvidence } from "@/lib/statements/statementDates";

/**
 * Statement History Card
 *
 * Shows a list of all uploaded statements with payment status.
 * Allows marking statements as paid/unpaid.
 */
export function StatementHistoryCard() {
  const statements = useCreditCardStore((state) => state.statements);
  const markStatementPaid = useCreditCardStore((state) => state.markStatementPaid);
  const updateStatement = useCreditCardStore((state) => state.updateStatement);
  const currency = useSettingsStore((state) => state.currency);
  const historyId = useId();
  const [expandedCards, setExpandedCards] = useState<Set<string>>(new Set());

  // Group statements by card
  const statementsByCard = useMemo(
    () => groupStatementsByCard(statements),
    [statements],
  );

  if (statements.length === 0) {
    return null;
  }

  const toggleExpanded = (cardKey: string) => {
    setExpandedCards((prev) => {
      const next = new Set(prev);
      if (next.has(cardKey)) {
        next.delete(cardKey);
      } else {
        next.add(cardKey);
      }
      return next;
    });
  };

  const handleMarkPaid = (statementId: string, paid: boolean, totalDue: number | null) => {
    if (paid) {
      markStatementPaid(statementId, new Date(), totalDue ?? undefined);
    } else {
      updateStatement(statementId, { isPaid: false, paidDate: undefined, paidAmount: undefined });
    }
  };

  // Calculate summary stats
  const totalStatements = statements.length;
  const paidStatements = statements.filter((s) => s.isPaid).length;

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <History className="w-4 h-4 text-primary" />
          Statement History
          <Badge variant="secondary" className="ml-auto text-xs">
            {paidStatements}/{totalStatements} Paid
          </Badge>
        </CardTitle>
        <p className="text-xs text-muted-foreground">All imported statements</p>
      </CardHeader>
      <CardContent className="space-y-3">
        {Array.from(statementsByCard.entries()).map(([cardKey, cardStatements], index) => {
          const listId = `${historyId}-statements-${index}`;
          const firstStatement = cardStatements[0];
          if (!firstStatement) return null;
          const { cardIssuer: issuer, cardLastFour: lastFour } = firstStatement;
          const cardLabel = `${identityText(issuer)} ****${identityText(lastFour)}`;
          const isExpanded = expandedCards.has(cardKey);
          const cardPaidCount = cardStatements.filter((s) => s.isPaid).length;

          return (
            <div key={cardKey} className="border rounded-lg overflow-hidden">
              {/* Card Header - Always visible */}
              <button
                type="button"
                aria-expanded={isExpanded}
                aria-controls={listId}
                onClick={() => toggleExpanded(cardKey)}
                className="w-full flex flex-wrap items-center justify-between gap-2 p-3 text-left bg-muted/30 hover:bg-muted/50 transition-colors"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <FileText className="w-4 h-4 text-muted-foreground" />
                  <span className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">
                    {cardLabel}
                  </span>
                  <Badge variant="outline" className="text-xs">
                    {cardStatements.length} statements
                  </Badge>
                </div>
                <div className="ml-auto flex items-center gap-2">
                  <Badge
                    variant={cardPaidCount === cardStatements.length ? "secondary" : "outline"}
                    className="text-xs"
                  >
                    {cardPaidCount}/{cardStatements.length} Paid
                  </Badge>
                  {isExpanded ? (
                    <ChevronUp className="w-4 h-4 text-muted-foreground" />
                  ) : (
                    <ChevronDown className="w-4 h-4 text-muted-foreground" />
                  )}
                </div>
              </button>

              {/* Statement List - Expandable */}
              <div id={listId} hidden={!isExpanded} className="divide-y">
                {isExpanded && cardStatements.map((stmt) => {
                  const statementLabel = describeDateEvidence(statementDateEvidence(stmt));
                  const dueDate = readStatementDate(stmt.paymentDueDate);
                  const action = stmt.isPaid ? "Unpaid" : "Paid";
                  return (
                    <div
                      key={stmt.id}
                      className={`@container flex flex-wrap items-center justify-between gap-3 p-3 border-l-2 ${
                        stmt.isPaid ? "bg-muted/30 border-l-success" : "border-l-transparent"
                      }`}
                    >
                      <div className="space-y-1">
                        <div className="text-sm font-medium">
                          {statementLabel}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {dueDate
                            ? `Due: ${format(dueDate, "MMM dd, yyyy")}` : 'Due date not available'}
                        </div>
                      </div>
                      <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-3">
                        <div className="font-mono text-sm font-semibold [overflow-wrap:anywhere]">
                          {formatCurrency(stmt.totalDue, currency)}
                        </div>
                        <div className="flex items-center gap-1 @[13rem]:gap-3">
                          {stmt.isPaid ? (
                            <Badge variant="secondary" className="text-xs">
                              <Check className="hidden @[13rem]:block w-3 h-3 mr-1 text-success" />
                              Paid
                            </Badge>
                          ) : (
                            <Badge variant="outline" className="text-xs">
                              <Clock className="hidden @[13rem]:block w-3 h-3 mr-1" />
                              Unpaid
                            </Badge>
                          )}
                          <div className="flex items-center gap-1 text-xs">
                            <span className="whitespace-nowrap text-muted-foreground">Mark as</span>
                            <Button
                              aria-label={`Mark as ${action} for ${cardLabel}, ${statementLabel}`}
                              size="sm"
                              variant={stmt.isPaid ? "default" : "outline"}
                              className="h-6 px-2 text-xs"
                              onClick={() => handleMarkPaid(stmt.id, !stmt.isPaid, stmt.totalDue)}
                            >
                              {action}
                            </Button>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
