import type { Transaction } from "@/types";
import { getMerchantRuleDecision, getMerchantRuleInput } from "@/lib/categorization/merchantRules";
import { useMerchantRuleStore } from "@/lib/store/merchantRuleStore";
import { debugLog } from "@/lib/utils/debug";

export function findMerchantRuleForTransaction(transaction: Transaction) {
  return useMerchantRuleStore.getState().getRule(getMerchantRuleInput(transaction));
}

export function teachMerchantRuleFromTransaction(transaction: Transaction): boolean {
  const decision = getMerchantRuleDecision(transaction);
  if (!decision) {
    return false;
  }

  debugLog({ file: 'lib/services/merchantRuleService.ts', method: 'teachMerchantRuleFromTransaction', sensitive: true }, 'MerchantRules', '[LEARNED]', {
    merchantKey: decision.merchantKey,
    categoryId: decision.categoryId,
    narration: transaction.description?.substring(0, 80),
  });

  useMerchantRuleStore.getState().upsertRule(decision);
  return true;
}

export function teachMerchantRulesFromConfirmedTransactions(
  originalCategoryIds: Readonly<Record<string, string>>,
  reviewedTransactions: Transaction[],
): number {
  const decisions = [];

  for (const reviewedTransaction of reviewedTransactions) {
    if (!Object.prototype.hasOwnProperty.call(originalCategoryIds, reviewedTransaction.id)) {
      continue;
    }

    const categoryChanged = reviewedTransaction.category.id !== originalCategoryIds[reviewedTransaction.id];
    const manualCategoryEdit = reviewedTransaction.categorizedBy === "manual";

    if (!categoryChanged || !manualCategoryEdit) {
      continue;
    }

    const decision = getMerchantRuleDecision(reviewedTransaction);
    if (decision) decisions.push(decision);
  }

  if (decisions.length) useMerchantRuleStore.getState().upsertRules(decisions);
  return decisions.length;
}
