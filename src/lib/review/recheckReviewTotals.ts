import type { ReviewSessionPayload } from '@/lib/pipelines/types';
import type { Transaction } from '@/models/Transaction';
import { recheckStatementTotals } from '@/lib/verification/verificationEngine';
import type { VerificationReport } from '@/lib/verification/verificationEngine';
import { buildVerificationWarnings } from '@/lib/services/statementVerificationService';
import { hasDuplicateReviewFlag } from './reviewReasons';

/** Review retains summary numbers, not the PDF text. Never imply a new source check. */
export function recheckReviewTotals(session: ReviewSessionPayload, rows: Transaction[]) {
  const summary = session.statementSummary;
  const original = session.verificationReport;
  if (!original) return original;
  const flaggedBefore = new Set(session.transactions.filter(hasDuplicateReviewFlag).map(row => row.id));
  const flaggedNow = new Set(rows.filter(hasDuplicateReviewFlag).map(row => row.id));
  const duplicates = original.duplicates.filter(row => !flaggedBefore.has(row.id) || flaggedNow.has(row.id));
  const report = duplicates.length === original.duplicates.length ? original : { ...original, duplicates };
  if (!summary || !report) return report;
  if (session.statementType === 'credit_card' && 'totalDue' in summary) {
    return recheckStatementTotals(rows, {
      kind: 'credit_card', currency: session.currency.code,
      previousBalance: summary.previousBalance ?? undefined,
      totalDue: summary.totalDue ?? undefined,
      purchasesAndCharges: summary.purchasesAndCharges ?? undefined,
      paymentsReceived: summary.paymentsReceived ?? undefined,
      interestCharged: summary.interestCharged ?? undefined,
      lateFee: summary.lateFee ?? undefined,
      otherCharges: summary.otherCharges ?? undefined,
      financeCharges: summary.financeCharges ?? undefined,
    }, report);
  }
  if (session.statementType === 'bank' && 'closingBalance' in summary) {
    return recheckStatementTotals(rows, {
      kind: 'bank', currency: session.currency.code,
      openingBalance: summary.openingBalance ?? undefined,
      closingBalance: summary.closingBalance ?? undefined,
    }, report);
  }
  return report;
}

/** Replace only warnings produced by verification; retain extraction/import warnings. */
export function reviewWarningsAfterTotalsRecheck(session: ReviewSessionPayload, report: VerificationReport) {
  if (!session.statementType || !session.verificationReport) return session.warnings;
  const oldWarnings = new Set(buildVerificationWarnings(session.statementType, session.verificationReport));
  return [
    ...session.warnings.filter(warning => !oldWarnings.has(warning)),
    ...buildVerificationWarnings(session.statementType, report),
  ];
}
