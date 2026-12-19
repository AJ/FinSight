/**
 * Pure computation for StatementHistoryCard.
 *
 * Groups credit card statements by card and sorts by statement date.
 */

export interface StatementLike {
  id?: string;
  cardIssuer: string;
  cardLastFour: string;
  statementDate: Date | string | null;
  statementPeriod?: { end: Date | string | null };
  lastTransactionDate?: Date | string | null;
}

import { statementDateEvidence } from "@/lib/statements/statementDates";
import { cardStatementKey, hasMalformedCardIdentity } from '@/lib/statements/identity';

export function groupStatementsByCard<T extends StatementLike>(
  statements: T[],
): Map<string, T[]> {
  const groups = new Map<string, T[]>();

  for (const [index, stmt] of statements.entries()) {
    const key = hasMalformedCardIdentity(stmt)
      ? cardStatementKey({ ...stmt, id: stmt.id ?? `unidentified-row-${index}` })
      : JSON.stringify([stmt.cardIssuer, stmt.cardLastFour]);
    if (!groups.has(key)) {
      groups.set(key, []);
    }
    groups.get(key)!.push(stmt);
  }

  for (const [, stmts] of groups) {
    stmts.sort(
      (a, b) => (statementDateEvidence(b).date?.getTime() ?? -Infinity) -
        (statementDateEvidence(a).date?.getTime() ?? -Infinity) || 0,
    );
  }

  return groups;
}
