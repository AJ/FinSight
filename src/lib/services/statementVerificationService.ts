import { Transaction } from "@/types";
import { verifyStatement } from "@/lib/verification/verificationEngine";
import type { VerificationReport } from "@/lib/verification/verificationEngine";
import type { ExtractionBundle } from "@/lib/parsers/contracts";
import { createCurrencyDecimalFormatter } from '@/lib/currencyPrecision';
import { balanceExplanation, verificationChecks } from '@/lib/verification/verificationStatus';

function mergeVerificationConfidence(
  transactions: Transaction[],
  report: VerificationReport,
): Transaction[] {
  // Verified and rejected both carry an engine score (0-100). Key both so a rejected row
  // gets its low score stamped — otherwise it reads verificationConfidence undefined and
  // the review tooltip can only show category confidence, hiding the verification failure
  // that flagged it.
  const scoreById = new Map<string, number>();
  for (const v of report.verified) {
    if (v && typeof v.id === 'string' && typeof v.confidence === 'number') {
      scoreById.set(v.id, v.confidence);
    }
  }
  for (const r of report.rejected) {
    if (r && typeof r.id === 'string' && typeof r.confidence === 'number') {
      scoreById.set(r.id, r.confidence);
    }
  }

  return transactions.map((t) => {
    const raw = scoreById.get(t.id);
    return Transaction.fromJSON({
      ...t.toJSON(),
      // The report scores confidence 0-100 (a weighted sum in verificationEngine).
      // Transaction.verificationConfidence is 0-1, matching categoryConfidence and
      // llmConfidence (the extraction score), and what ReviewTransactionRow's thresholds expect. Normalize
      // at this boundary so the report's native scale doesn't leak onto the model.
      verificationConfidence: typeof raw === 'number' ? raw / 100 : undefined,
    });
  });
}

export function buildVerificationWarnings(
  kind: 'bank' | 'credit_card',
  report: VerificationReport,
): string[] {
  const checks = verificationChecks(report);
  if (kind === "bank") {
    if (checks.balance === 'unavailable') {
      return [`Balance verification unavailable. ${balanceExplanation(report)}`];
    }
    if (checks.balance === 'mismatch') {
      // Primary failure: numbers don't balance
      const { currency, difference } = report.reconciliation;
      const diff = difference === undefined ? undefined : currency
        ? createCurrencyDecimalFormatter(currency)(difference) + ' ' + currency : String(difference);
      return [
        `Balance reconciliation${diff !== undefined ? ` difference of ${diff}` : ' mismatch'}.` +
        ` Review carefully or re-upload the statement.`,
      ];
    }

    if (report.rejected.length > 0) {
      // Numbers balance but some transactions unverified
      return [
        `Reconciliation balanced but ${report.rejected.length} transaction(s) ` +
        `could not be fully checked against source text. ` +
        `Compare the imported transactions with the statement before import.`,
      ];
    }

    return [];
  }

  // CC: check ccAggregate
  if (report.ccAggregate) {
    const totalsFailed = checks.balance === 'mismatch';
    const sumsFailed = checks.transactions === 'mismatch';
    const unavailableWarnings: string[] = [];
    if (checks.balance === 'unavailable') unavailableWarnings.push(balanceExplanation(report));
    const issue = report.ccAggregate.transactionSums.comparisonIssue;
    if (issue || checks.transactions === 'unavailable') {
      unavailableWarnings.push(issue ?? 'Transaction totals could not be verified.');
    }

    if (totalsFailed && sumsFailed) {
      return [
        `Credit card statement verification failed: totals and transaction sums do not reconcile.` +
        ` Review carefully before import.`,
        ...unavailableWarnings,
      ];
    }

    if (totalsFailed) {
      return [
        `Credit card statement totals do not fully reconcile. Review carefully before import.`,
        ...unavailableWarnings,
      ];
    }

    if (sumsFailed) {
      return [
        `Credit card transaction sums do not fully reconcile. Compare the debit and credit totals before import.`,
        ...unavailableWarnings,
      ];
    }

    if (unavailableWarnings.length > 0) return unavailableWarnings;

    if (report.rejected.length > 0) {
      return [
        `Reconciliation balanced but ${report.rejected.length} transaction(s) ` +
        `could not be fully checked against source text. ` +
        `Compare the imported transactions with the statement before import.`,
      ];
    }
  }

  return [];
}

export function attachVerificationToExtractionBundle(
  bundle: ExtractionBundle,
): ExtractionBundle & { verificationReport?: VerificationReport } {
  if (!bundle.verificationInputs) return bundle;

  const inputs = bundle.verificationInputs;

  // Verify the current classified rows. Aggregate comparisons use direction and amount,
  // not subtype, so a category correction cannot change a combined statement total.
  const report = verifyStatement(
    inputs.rawText,
    bundle.transactions,
    { kind: inputs.kind, ...inputs.meta },
    bundle.dateOrderEvidence,
  );

  return {
    ...bundle,
    transactions: mergeVerificationConfidence(bundle.transactions, report),
    verificationReport: report,
    warnings: [
      ...bundle.warnings,
      ...buildVerificationWarnings(inputs.kind, report),
    ],
  };
}
