import { parseDate } from '@/lib/parsers/dateParser';
import { calendarDateKey, formatDate } from '@/lib/dateFormatter';
import type { BankStatementSummary } from '@/models/BankStatementSummary';
import { isKnownAmount } from './amountCoverage';

type DateValue = Date | string | null | undefined;
export type StatementDateBasis = 'statement_date' | 'period_end' | 'last_transaction' | 'closing_balance' | null;
export interface DateEvidence { date: Date | null; basis: StatementDateBasis }
export interface StatementDates {
  id?: string;
  statementDate?: DateValue;
  statementPeriod?: { end?: DateValue };
  statementPeriodEnd?: DateValue;
  lastTransactionDate?: DateValue;
}

/** Null stays unknown; unsupported or impossible dates never become an epoch or a rollover. */
export function readStatementDate(value: DateValue): Date | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? new Date(value) : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const normalized = value.trim();
  const isoDay = normalized.match(/^(\d{4}-\d{2}-\d{2})(?:T|$)/)?.[1];
  if (isoDay && !parseDate(isoDay)) return null;
  const parsed = parseDate(normalized);
  if (!parsed) return null;
  // A calendar date has no UTC offset. Preserve its printed day using the existing parser;
  // timestamps still represent their original instant, including explicit offsets.
  const date = isoDay && normalized.includes('T') ? new Date(normalized) : parsed;
  return Number.isFinite(date.getTime()) ? date : null;
}

export function statementDateEvidence(statement: StatementDates): DateEvidence {
  const candidates: [StatementDateBasis, DateValue][] = [
    ['statement_date', statement.statementDate],
    ['period_end', statement.statementPeriod?.end ?? statement.statementPeriodEnd],
    ['last_transaction', statement.lastTransactionDate],
  ];
  for (const [basis, value] of candidates) {
    const date = readStatementDate(value);
    if (date) return { date, basis };
  }
  return { date: null, basis: null };
}

export function bankBalanceDateEvidence(summary: BankStatementSummary): DateEvidence {
  const closing = readStatementDate(summary.closingBalanceDate);
  if (closing) return { date: closing, basis: 'closing_balance' };
  const end = readStatementDate(summary.statementPeriodEnd);
  return end ? { date: end, basis: 'period_end' } : statementDateEvidence(summary);
}

export function describeDateEvidence(evidence: DateEvidence): string {
  if (!evidence.date) return 'Statement date unknown — freshness cannot be established';
  const labels = {
    statement_date: 'Statement date', period_end: 'Statement period end',
    last_transaction: 'Date estimated from latest transaction', closing_balance: 'Closing-balance date',
  };
  return `${labels[evidence.basis!]}: ${formatDate(evidence.date)}`;
}

/** Deterministic best effort, with ambiguity retained rather than claimed as proven recency. */
export function selectLatestStatement<T extends StatementDates>(
  statements: T[], evidenceOf: (statement: T) => DateEvidence = statementDateEvidence,
) {
  const ordered = [...statements].sort((a, b) => {
    const difference = (evidenceOf(b).date?.getTime() ?? -Infinity) - (evidenceOf(a).date?.getTime() ?? -Infinity);
    return Number.isNaN(difference) || difference === 0
      ? (a.id ?? '').localeCompare(b.id ?? '') : difference;
  });
  const statement = ordered[0];
  const evidence = statement ? evidenceOf(statement) : { date: null, basis: null };
  const undatedCount = statements.filter(s => !evidenceOf(s).date).length;
  const ambiguous = !!statement && (undatedCount > 0 && statements.length > 1 ||
    ordered.slice(1).some(s => evidenceOf(s).date?.getTime() === evidence.date?.getTime()));
  return { statement, evidence, ambiguous, undatedCount };
}

export function selectBankBalance(
  summaries: BankStatementSummary[], asOf?: Date, allowUndated = false,
) {
  const cutoffDay = asOf && Number.isFinite(asOf.getTime()) ? calendarDateKey(asOf) : null;
  const eligible = summaries.filter(summary => {
    const evidence = bankBalanceDateEvidence(summary);
    if (!asOf) return true;
    if (!evidence.date) return allowUndated;
    // Recorded bank snapshots have calendar-day precision; today's balance need not wait for midnight.
    return cutoffDay !== null && calendarDateKey(evidence.date) <= cutoffDay;
  });
  const usable = eligible.filter(s => isKnownAmount(s.closingBalance));
  const selected = selectLatestStatement(usable, bankBalanceDateEvidence);
  const missingBalances = eligible.filter(s => !isKnownAmount(s.closingBalance) &&
    (!selected.evidence.date || !bankBalanceDateEvidence(s).date || bankBalanceDateEvidence(s).date! >= selected.evidence.date));
  return { ...selected, missingBalances };
}
