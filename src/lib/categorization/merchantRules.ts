import type { SourceType, Transaction } from "@/types";
import { debugLog } from "@/lib/utils/debug";

export type MerchantRuleDirection = "credit" | "debit" | "any";
export type MerchantRuleSourceType = SourceType | "any";
export type MerchantRuleStatus = "confident" | "ambiguous";
export type MerchantRuleStatusReason =
  | "single-category"
  | "conflict"
  | "dominance-restored";

const MERCHANT_RULE_MIN_CONFIRMATIONS = 3;
const MERCHANT_RULE_MIN_LEAD = 2;

export interface MerchantRule {
  merchantKey: string;
  direction: MerchantRuleDirection;
  sourceType: MerchantRuleSourceType;
  categoryVotes: Record<string, number>;
  activeCategoryId?: string;
  status: MerchantRuleStatus;
  lastConfirmedCategoryId?: string;
  lastConfirmedAt: string;
  sampleDescription: string;
  totalConfirmations: number;
  runnerUpCategoryId?: string;
  statusReason?: MerchantRuleStatusReason;
}

export interface MerchantRuleMatchInput {
  merchantKey: string;
  direction: MerchantRuleDirection;
  sourceType: MerchantRuleSourceType;
}

export interface MerchantRuleDecision {
  merchantKey: string;
  categoryId: string;
  direction: MerchantRuleDirection;
  sourceType: MerchantRuleSourceType;
  sampleDescription: string;
}

/** Identity comparison only: never reinterpret a supplied name as a brand or remove name components. */
export function buildMerchantKey(rawText?: string | null): string {
  if (!rawText || !rawText.trim()) {
    return "__unknown__";
  }

  return rawText.replace(/\s+/g, " ")
    .trim()
    .toUpperCase()
    // The same accented letter may be encoded as one character or two.
    .normalize('NFC');
}

export function getMerchantRuleInput(
  transaction: Pick<Transaction, "description" | "merchant" | "type" | "sourceType">,
): MerchantRuleMatchInput {
  return {
    merchantKey: buildMerchantKey(transaction.merchant?.trim() || transaction.description),
    direction: transaction.type,
    sourceType: transaction.sourceType ?? "any",
  };
}

export function getMerchantRuleDecision(
  transaction: Pick<
    Transaction,
    "description" | "merchant" | "type" | "sourceType" | "category"
  >,
): MerchantRuleDecision | null {
  const input = getMerchantRuleInput(transaction);
  if (input.merchantKey === '__unknown__') return null;

  return {
    ...input,
    categoryId: transaction.category.id,
    sampleDescription: transaction.description,
  };
}

export function applyMerchantRuleDecision(
  existingRule: MerchantRule | undefined,
  decision: MerchantRuleDecision,
  confirmedAt: string,
): MerchantRule {
  if (!existingRule) {
    return {
      merchantKey: decision.merchantKey,
      direction: decision.direction,
      sourceType: decision.sourceType,
      categoryVotes: {
        [decision.categoryId]: 1,
      },
      activeCategoryId: decision.categoryId,
      status: "confident",
      lastConfirmedCategoryId: decision.categoryId,
      lastConfirmedAt: confirmedAt,
      sampleDescription: decision.sampleDescription,
      totalConfirmations: 1,
      runnerUpCategoryId: undefined,
      statusReason: "single-category",
    };
  }

  const categoryVotes = {
    ...existingRule.categoryVotes,
    [decision.categoryId]: (existingRule.categoryVotes[decision.categoryId] ?? 0) + 1,
  };

  const totalConfirmations = Object.values(categoryVotes).reduce(
    (sum, count) => sum + count,
    0,
  );
  const resolvedState = resolveMerchantRuleState(categoryVotes);

  debugLog({ file: 'lib/categorization/merchantRules.ts', method: 'applyMerchantRuleDecision', sensitive: true }, 'MerchantRules', '[DISAMBIGUATION]', {
    merchantKey: existingRule.merchantKey,
    beforeStatus: existingRule.status,
    afterStatus: resolvedState.status,
    categoryId: decision.categoryId,
  });

  return {
    merchantKey: existingRule.merchantKey,
    direction: existingRule.direction,
    sourceType: existingRule.sourceType,
    categoryVotes,
    activeCategoryId: resolvedState.activeCategoryId,
    status: resolvedState.status,
    lastConfirmedCategoryId: decision.categoryId,
    lastConfirmedAt: confirmedAt,
    sampleDescription: decision.sampleDescription,
    totalConfirmations,
    runnerUpCategoryId: resolvedState.runnerUpCategoryId,
    statusReason: resolvedState.statusReason,
  };
}

function getSpecificityScore(
  rule: Pick<MerchantRule, "direction" | "sourceType">,
  input: MerchantRuleMatchInput,
): number {
  const directionScore =
    rule.direction === input.direction ? 2 : rule.direction === "any" ? 1 : 0;
  const sourceTypeScore =
    rule.sourceType === input.sourceType ? 2 : rule.sourceType === "any" ? 1 : 0;

  return directionScore + sourceTypeScore;
}

function getSortedCategoryVotes(categoryVotes: Record<string, number>): [string, number][] {
  return Object.entries(categoryVotes)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function resolveMerchantRuleState(categoryVotes: Record<string, number>): {
  activeCategoryId?: string;
  status: MerchantRuleStatus;
  runnerUpCategoryId?: string;
  statusReason: MerchantRuleStatusReason;
} {
  const sortedVotes = getSortedCategoryVotes(categoryVotes);
  const topVote = sortedVotes[0];
  const runnerUpVote = sortedVotes[1];

  if (!topVote) {
    return {
      activeCategoryId: undefined,
      status: "ambiguous",
      runnerUpCategoryId: undefined,
      statusReason: "conflict",
    };
  }

  if (!runnerUpVote) {
    return {
      activeCategoryId: topVote[0],
      status: "confident",
      runnerUpCategoryId: undefined,
      statusReason: "single-category",
    };
  }

  const lead = topVote[1] - runnerUpVote[1];
  if (
    topVote[1] >= MERCHANT_RULE_MIN_CONFIRMATIONS &&
    lead >= MERCHANT_RULE_MIN_LEAD
  ) {
    return {
      activeCategoryId: topVote[0],
      status: "confident",
      runnerUpCategoryId: runnerUpVote[0],
      statusReason: "dominance-restored",
    };
  }

  return {
    activeCategoryId: undefined,
    status: "ambiguous",
    runnerUpCategoryId: runnerUpVote[0],
    statusReason: "conflict",
  };
}

export function findMatchingMerchantRule(
  rules: MerchantRule[],
  input: MerchantRuleMatchInput,
): MerchantRule | null {
  if (input.merchantKey === '__unknown__') return null;
  const candidates = rules
    .filter(
      (rule) =>
        rule.merchantKey === input.merchantKey &&
        (rule.direction === input.direction || rule.direction === "any") &&
        (rule.sourceType === input.sourceType || rule.sourceType === "any"),
    )
    .sort(
      (a, b) =>
        getSpecificityScore(b, input) - getSpecificityScore(a, input) ||
        b.totalConfirmations - a.totalConfirmations ||
        b.lastConfirmedAt.localeCompare(a.lastConfirmedAt),
    );

  if (candidates.length === 0) {
    return null;
  }

  const best = candidates[0];
  const tied = candidates.filter(
    (rule) => getSpecificityScore(rule, input) === getSpecificityScore(best, input),
  );

  // A specific conflict must block a broader rule, even if it has more votes.
  if (tied.some((rule) => rule.status !== "confident" || !rule.activeCategoryId ||
    rule.activeCategoryId !== best.activeCategoryId)) {
    return null;
  }

  debugLog({ file: 'lib/categorization/merchantRules.ts', method: 'findMatchingMerchantRule', sensitive: true }, 'MerchantRules', '[MATCH]', {
    inputKey: input.merchantKey,
    inputDirection: input.direction,
    candidateCount: candidates.length,
    selectedKey: best.merchantKey,
  });

  return best;
}
