"use client";

import { useLocalCalendarDay } from "@/lib/useLocalCalendarDay";
import { statementDateEvidence } from "@/lib/statements/statementDates";
import { Card, CardContent } from "@/components/ui/card";
import { useCreditCardStore } from "@/lib/store/creditCardStore";
import { useSettingsStore } from "@/lib/store/settingsStore";
import { formatCurrency } from "@/lib/currencyFormatter";
import { outstandingByCard, cardAmountCoverage, outstandingOf } from "@/lib/analytics";

export function TotalOutstandingWidget() {
  const statements = useCreditCardStore(state => state.statements);
  const currency = useSettingsStore(state => state.currency);
  useLocalCalendarDay();
  if (!statements.length) return null;

  // Exclude future statements before choosing each card's latest bill. Undated bills
  // remain eligible, with their missing dates disclosed alongside the total.
  const asOf = new Date();
  const rows = outstandingByCard(statements, asOf);
  const coverage = cardAmountCoverage(statements, outstandingOf, asOf);
  const hasFuture = statements.some(statement => {
    const date = statementDateEvidence(statement).date;
    return date && date > asOf;
  });
  const total = coverage.value;
  const incomplete = coverage.missingIds.length > 0;
  const amountNotes = coverage.identityUnavailable ? ['Combined total unavailable. Some saved statements have invalid card identification, so their balances cannot be combined reliably. Individual statement amounts remain visible in Your Cards.'] : incomplete ? [`Incomplete — amount due missing for ${coverage.missingIds.length} card(s).`,
    ...rows.map(r => `${r.cardIssuer} ****${r.cardLastFour}: ${r.outstanding === null ? 'Amount due not available' : formatCurrency(r.outstanding, currency)}`)] : [];
  const breakdown = coverage.identityUnavailable ? [] : rows
    .filter((r) => r.outstanding !== null && r.outstanding > 0)
    .map((r) => formatCurrency(r.outstanding, currency));
  const dateNotes = rows.filter(row => row.dateBasis !== 'statement_date' || row.ambiguous)
    .map(row => `${row.cardIssuer} ****${row.cardLastFour}: ${row.dateLabel}${row.ambiguous ? ' — ordering ambiguous; best effort' : ''}`);

  return (
    <Card role="region" aria-label="Card outstanding">
      <CardContent className="p-4 [overflow-wrap:anywhere]">
        <div className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wide">
          {incomplete ? 'Known outstanding subtotal' : 'Total Outstanding'}
        </div>
        <div aria-label="Outstanding amount" className="text-2xl font-bold mt-1.5">{!rows.length ? 'Unavailable' : total === null ? coverage.identityUnavailable ? 'Unavailable' : 'Amount due not available' : formatCurrency(total, currency)}</div>
        {hasFuture && <p className="mt-2 text-sm text-muted-foreground">Future-dated statements are excluded from this total.</p>}
          {amountNotes.map(note => <p key={note} className="text-sm text-muted-foreground mt-2">{note}</p>)}
        {dateNotes.map(note => <p key={note} className="text-sm text-muted-foreground mt-2">{note}</p>)}
        {breakdown.length > 1 && (
          <div className="text-xs text-muted-foreground mt-1">{breakdown.join(" + ")}</div>
        )}
      </CardContent>
    </Card>
  );
}
