import type { CCSummary } from "@/lib/parsers/extractSummary";
import { reviewSessionRepository } from "@/lib/review/reviewSessionRepository";
import { teachMerchantRulesFromConfirmedTransactions } from "@/lib/services/merchantRuleService";
import { runPostImportJobs } from "@/lib/services/postImportJobService";
import { getExtractionFailures, extractionRecoveryInstruction } from '@/lib/review/extractionFailures';
import type { ReviewFinalizeDependencies, ReviewFinalizeResult } from "./types";
import type { Transaction } from "@/types";
import type { CreditCardStatement } from "@/types/creditCard";
import { assertValidTransactionSource } from "@/models/Transaction";
import { hasHardReason } from "@/lib/review/reviewReasons";
import { readStatementDate } from "@/lib/statements/statementDates";
import { validateBankSummary, validateCCSummary } from "@/lib/verification/validationEngine";
import { validateEditableTransactionFields, validateTransactionClassification } from '@/lib/review/reviewReasons';

function toCreditCardStatement(summary: CCSummary, fileName: string, lastTransactionDate: Date | null): CreditCardStatement {
  return {
    id: crypto.randomUUID(),
    fileName,
    parseDate: new Date(),
    cardLastFour: summary.cardLastFour || "",
    cardIssuer: summary.cardIssuer || "",
    cardHolder: summary.cardHolder || undefined,
    statementPeriod: {
      start: readStatementDate(summary.statementPeriodStart),
      end: readStatementDate(summary.statementPeriodEnd),
    },
    statementDate: readStatementDate(summary.statementDate),
    paymentDueDate: readStatementDate(summary.paymentDueDate),
    lastTransactionDate,
    totalDue: summary.totalDue ?? null,
    minimumDue: summary.minimumDue ?? null,
    creditLimit: summary.creditLimit ?? null,
    availableCredit: summary.availableCredit ?? null,
    previousBalance: summary.previousBalance ?? null,
    paymentsReceived: summary.paymentsReceived ?? null,
    purchasesAndCharges: summary.purchasesAndCharges ?? null,
    interestCharged: summary.interestCharged ?? null,
    lateFee: summary.lateFee ?? null,
    otherCharges: summary.otherCharges ?? null,
    financeCharges: summary.financeCharges ?? null,
    cashbackEarned: summary.cashbackEarned ?? null,
    rewardPoints: summary.rewardPoints
      ? {
          openingBalance: summary.rewardPoints.opening ?? null,
          earned: summary.rewardPoints.earned ?? null,
          redeemed: summary.rewardPoints.redeemed ?? null,
          expired: null,
          closingBalance: summary.rewardPoints.closing ?? null,
          expiringNext: undefined,
          expiringNextDate: undefined,
          ...(summary.rewardPoints.changes === undefined ? {} : { changes: summary.rewardPoints.changes }),
          ...(summary.rewardPoints.expiry === undefined ? {} : { expiry: summary.rewardPoints.expiry }),
        }
      : undefined,
    isPaid: false,
  };
}

export async function finalizeReviewImport(
  reviewedTransactions: Transaction[],
  dependencies: ReviewFinalizeDependencies,
): Promise<ReviewFinalizeResult> {
  const importDate = new Date();
  const reviewSession = reviewSessionRepository.load();
  if (!reviewSession) {
    throw new Error("No staged review session found.");
  }
  if (getExtractionFailures(reviewSession).length > 0) {
    throw new Error(`Extraction incomplete: source data could not be read reliably. ${extractionRecoveryInstruction(reviewSession.format)}`);
  }

  // Reject the batch before learning rules, writing stores or clearing the review session.
  if (reviewedTransactions.length === 0) throw new Error('No transactions to import.');
  // An invalid source can itself trigger a review flag. Report the specific cause first.
  for (const transaction of reviewedTransactions) assertValidTransactionSource(transaction.sourceType);
  if (reviewedTransactions.some((transaction) => hasHardReason(transaction.reviewReasons))) {
    throw new Error("Some transactions still require review. Resolve their blocking issues before importing.");
  }
  // A posting already in the ledger still supplies date evidence for this statement.
  let lastTransactionDate: Date | null = null;
  for (const transaction of reviewedTransactions) {
    const fieldError = validateEditableTransactionFields(transaction);
    if (fieldError) throw new Error(`Transaction fields are not valid. ${fieldError}`);
    if (validateTransactionClassification(transaction.sourceType, {
      transactionSubType: transaction.transactionSubType, type: transaction.type, category: transaction.category.id,
    })) {
      throw new Error("Transaction classification is not valid for its source and direction. Correct its subtype and category in review.");
    }
    const date = readStatementDate(transaction.date);
    if (date && (!lastTransactionDate || date > lastTransactionDate)) lastTransactionDate = date;
  }

  let summary = reviewSession.statementSummary;
  if (summary != null) {
    if (reviewSession.statementType !== 'bank' && reviewSession.statementType !== 'credit_card') {
      throw new Error('Cannot validate the statement summary without its bank or credit-card source.');
    }
    const result = reviewSession.statementType === 'bank'
      ? validateBankSummary(summary, importDate) : validateCCSummary(summary, importDate);
    if (!result.valid || !result.data) throw new Error(result.errors.join('; '));
    summary = result.data;
  }

  const sourceFileHash = reviewSession.sourceMetadata?.sourceFileHash;
  const isDuplicateImport = reviewSession.sourceMetadata?.isDuplicateImport;
  const stampedTransactions = sourceFileHash
    ? reviewedTransactions.map((t) => t.cloneWith({ sourceFileHash }))
    : reviewedTransactions;

  const accepted = dependencies.addTransactions(stampedTransactions, {
    skipDedup: isDuplicateImport === true,
  });

  const postImportJobsTriggered: string[] = [];
  const creditCardSummary =
    reviewSession.statementType === "credit_card" &&
    summary &&
    "cardLastFour" in summary
      ? summary
      : null;

  if (creditCardSummary && dependencies.addCreditCardStatement) {
    dependencies.addCreditCardStatement(
      toCreditCardStatement(creditCardSummary, reviewSession.fileName, lastTransactionDate),
    );
    postImportJobsTriggered.push("credit_card_statement_import");
  }

  const bankSummary =
    reviewSession.statementType === "bank" &&
    summary &&
    "closingBalance" in summary
      ? summary
      : null;

  if (bankSummary && dependencies.addBankSummary) {
    dependencies.addBankSummary({
      id: crypto.randomUUID(),
      accountNumber: bankSummary.accountNumber ?? null,
      bankName: bankSummary.bankName ?? null,
      statementDate: bankSummary.statementDate ?? null,
      closingBalanceDate: bankSummary.closingBalanceDate ?? null,
      lastTransactionDate: lastTransactionDate?.toISOString() ?? null,
      openingBalance: bankSummary.openingBalance ?? null,
      closingBalance: bankSummary.closingBalance ?? null,
      statementPeriodStart: bankSummary.statementPeriodStart ?? null,
      statementPeriodEnd: bankSummary.statementPeriodEnd ?? null,
      sourceFileHash: reviewSession.sourceMetadata?.sourceFileHash,
    });
    postImportJobsTriggered.push("bank_statement_summary_import");
  }

  // A failure to remember a category must never invite a second financial save.
  let learnedRuleUpdates = 0;
  let ruleWarning: string | undefined;
  if (accepted.length) {
    try {
      learnedRuleUpdates = teachMerchantRulesFromConfirmedTransactions(
        reviewSession.originalCategoryIds ?? {}, accepted,
      );
    } catch {
      ruleWarning = "Your category changes were saved, but FinSight couldn't remember them for future transactions.";
    }
    postImportJobsTriggered.push(...runPostImportJobs());
  }

  reviewSessionRepository.clear();

  return {
    importedCount: accepted.length,
    skippedCount: reviewedTransactions.length - accepted.length,
    ruleWarning,
    learnedRuleUpdates,
    postImportJobsTriggered,
    warnings: reviewSession.warnings ?? [],
  };
}
