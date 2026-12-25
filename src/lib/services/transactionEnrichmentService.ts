import { applyCategorizationResults, categorizeTransactions } from "@/lib/categorization/aiCategorizer";
import type { CategorizationOptions } from "@/lib/categorization/aiCategorizer";
import { CategorizedBy, Transaction } from "@/types";
import { toCategorizationInput } from "@/lib/categorization/types";
import { shouldSkipAICategorization } from "@/lib/categorization/core";
import { needsAttention, requiresManualClassification } from "@/lib/review/reviewReasons";

function categorizationStateKey(transaction: Transaction): string {
  return JSON.stringify({
    ...toCategorizationInput(transaction),
    categoryConfidence: transaction.categoryConfidence,
    dismissedReviewReasons: transaction.dismissedReviewReasons,
    date: transaction.date.getTime(),
    currency: transaction.localCurrency.code,
  });
}

export async function enrichImportedTransactions(
  transactions: Transaction[],
  options: CategorizationOptions,
): Promise<Transaction[]> {
  if (transactions.length === 0) {
    return [];
  }

  const results = await categorizeTransactions(transactions, options);
  return applyCategorizationResults(transactions, results);
}

export async function recategorizeStoredTransactions(
  transactions: Transaction[],
  options: CategorizationOptions,
): Promise<Transaction[]> {
  if (transactions.length === 0) {
    return [];
  }

  const results = await categorizeTransactions(transactions, options);
  return applyCategorizationResults(transactions, results);
}

export function mergeRecategorizedTransactions(
  currentTransactions: Transaction[],
  recategorizedTransactions: Transaction[],
  requestedTransactions: Transaction[],
) {
  const requestedById = new Map(requestedTransactions.map(transaction => [transaction.id, transaction]));
  const resultsById = new Map(recategorizedTransactions.map(transaction => [transaction.id, transaction]));

  let categorized = 0, needReview = 0, failed = 0;
  const transactions = currentTransactions.map(current => {
    const requested = requestedById.get(current.id);
    const result = resultsById.get(current.id);
    // A response describes the dispatch snapshot, not a newer user decision.
    if (!requested || shouldSkipAICategorization(toCategorizationInput(requested)) ||
        current.categorizedBy === CategorizedBy.Manual ||
        requiresManualClassification(current.reviewReasons) ||
        categorizationStateKey(current) !== categorizationStateKey(requested)) {
      return current;
    }

    // A failed/omitted/truncated attempt is not a replacement classification.
    // Explicitly unresolved model decisions can still carry a review explanation.
    const issue = result?.classificationIssue?.kind;
    const unresolved = issue === 'unresolved' || issue === 'category-conflict';
    if (!result || (!unresolved && (result.categorizedBy === CategorizedBy.Keyword || issue))) {
      failed++;
      return current;
    }

    if (unresolved || needsAttention(result.reviewReasons)) needReview++;
    else categorized++;

    // Retain newer non-classification metadata from the current saved row.
    return current.cloneWith({
      merchant: result.merchant,
      category: result.category.id,
      transactionSubType: result.transactionSubType,
      categoryConfidence: result.categoryConfidence,
      categorizedBy: result.categorizedBy,
      reviewReasons: result.reviewReasons,
      dismissedReviewReasons: result.dismissedReviewReasons,
      classificationIssue: result.classificationIssue,
    });
  });
  // Rows deleted during generation are also skipped.
  const skipped = requestedTransactions.length - categorized - needReview - failed;
  return { transactions, categorized, needReview, skipped, failed };
}
