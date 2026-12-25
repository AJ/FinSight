import { Transaction, CategorizedBy } from "@/types";
import { Category } from "@/models/Category";
import { getClient } from "@/lib/llm/index";
import { formatSubType } from '@/models/Transaction';
import { saveTokenBudgetProfile } from '@/lib/llm/client';
import { ENFORCE_JSON_SCHEMA_ON_WIRE, LLMError, LLMProvider } from "@/lib/llm/types";
import {
  getContextWindowInfo,
  calculateMaxItems,
  estimateTokens,
  overflowKind,
  getBudgetContext,
  type BudgetContext,
  estimateRequestBudget,
  observeRequestUsage,
  tokenBudgetKey,
} from "@/lib/llm/contextWindow";
import { buildCategorizationPrompt, CATEGORIZATION_SYSTEM_PROMPT } from "./prompts";
import { buildCategorizationSchema, MAX_CLASSIFICATION_REASON_LENGTH } from './batchContract';
import { findMerchantRuleForTransaction } from "@/lib/services/merchantRuleService";
import { isValidCombo, defaultSubtype } from "@/lib/classification/subtypeCategories";
import { requiresManualClassification, reviewFlagsAfterClassification } from "@/lib/review/reviewReasons";
import { debugLog } from "@/lib/utils/debug";
import type { StatementType } from "@/types/creditCard";
import {
  runCategorizationCore,
  shouldSkipAICategorization,
} from "./core";
import {
  CategorizationProgress,
  CategorizationResult,
  CategorizationTransactionInput,
  toCategorizationInput,
} from "./types";

export type { CategorizationProgress, CategorizationResult } from "./types";

// Per-transaction token estimates (linear-coupled regime, spec §6/§13). Starting values —
// calibrate live. INPUT = description + amount + date in the batch prompt; OUTPUT = category
// + confidence.
const INPUT_TOKENS_PER_TRANSACTION = 40;
// Reserve the larger of resolved output and a reason-bearing unresolved output,
// including status, UUID and JSON syntax.
// Withdrawal/Cash Withdrawal is the longest valid subtype/category combination.
// Estimate at call time so calibration changes affect the budget, not just input.
const OUTPUT_CHARACTERS = () => Math.max(
  JSON.stringify({ '00000000-0000-0000-0000-000000000000': {
    classificationStatus: 'resolved', transactionSubType: 'withdrawal', category: 'cash_withdrawal', confidence: 0.99,
  } }).length,
  JSON.stringify({ '00000000-0000-0000-0000-000000000000': {
    classificationStatus: 'unresolved', reason: 'x'.repeat(MAX_CLASSIFICATION_REASON_LENGTH),
  } }).length,
);
const MAX_BATCH_SIZE = 50;
const MIN_BATCH_SIZE = 5;

/**
 * Max transactions per batch via the linear-coupled solve (spec §6): input + output both
 * scale per transaction. `CATEGORIZATION_SYSTEM_PROMPT` is the fixed overhead (the persona +
 * category taxonomy + rules, delivered as the system message); the [MIN,MAX] clamp absorbs
 * any undercount.
 */
export function deriveBatchSize(contextWindowTokens: number, context?: BudgetContext): number {
  const raw = calculateMaxItems(
    contextWindowTokens,
    CATEGORIZATION_SYSTEM_PROMPT,
    INPUT_TOKENS_PER_TRANSACTION,
    estimateTokens('x'.repeat(OUTPUT_CHARACTERS()), context),
    context,
  );
  if (!raw || raw <= 0) return 1;
  return Math.max(MIN_BATCH_SIZE, Math.min(MAX_BATCH_SIZE, raw));
}

function fitsCategorizationBatch(
  contextWindowTokens: number,
  transactions: CategorizationTransactionInput[],
  statementType?: StatementType,
  context?: BudgetContext,
): boolean {
  const prompt = buildCategorizationPrompt(transactions, statementType);
  return estimateRequestBudget({ context, contextLimit: contextWindowTokens,
    messages: [{ role: 'system', content: CATEGORIZATION_SYSTEM_PROMPT }, { role: 'user', content: prompt }],
    output: { kind: 'records', records: transactions.length, sourceCharacters: prompt.length,
      recordCharacters: OUTPUT_CHARACTERS(), envelopeCharacters: 2 } }).status !== 'does-not-fit';
}

/**
 * Options for categorization.
 */
export interface CategorizationOptions {
  provider: LLMProvider;
  baseUrl: string;
  model?: string;
  statementType?: StatementType;
  onProgress?: (progress: CategorizationProgress) => void;
  signal?: AbortSignal;
}


/**
 * Classify transactions with the LLM, then apply compatible learned categories.
 */
export async function categorizeTransactions(
  transactions: Transaction[],
  options: CategorizationOptions
): Promise<CategorizationResult[]> {
  const assertActive = () => {
    if (options.signal?.aborted) throw new LLMError('Categorization cancelled', 'cancelled');
  };
  assertActive();
  if (transactions.length === 0) {
    return [];
  }

  const inputs = transactions.map(toCategorizationInput);
  const eligibleInputs = inputs.filter((transaction) => !shouldSkipAICategorization(transaction));

  if (eligibleInputs.length === 0) {
    return [];
  }

  if (!options.model?.trim()) {
    throw new Error('AI categorization requires a model. Configure a model in settings.');
  }

  const client = getClient(options.provider);
  const contextInfo = await getContextWindowInfo({
    provider: options.provider,
    baseUrl: options.baseUrl,
    model: options.model!.trim(),
  }, options.signal);
  const runtime = { provider: options.provider, baseUrl: options.baseUrl, model: options.model.trim() };
  const budgetContext = getBudgetContext(runtime, 'categorize');
  assertActive();

  const aiResults = await runCategorizationCore(eligibleInputs, {
    signal: options.signal,
    generate: async (prompt, batch) => {
      const decision = estimateRequestBudget({ context: getBudgetContext(runtime, 'categorize'), contextLimit: contextInfo.contextLength,
        messages: [{ role: 'system', content: CATEGORIZATION_SYSTEM_PROMPT }, { role: 'user', content: prompt }],
        output: { kind: 'records', records: batch.length, sourceCharacters: prompt.length,
          recordCharacters: OUTPUT_CHARACTERS(), envelopeCharacters: 2 } });
      const maxOutputTokens = decision.maxOutputTokens;
      if (decision.status === 'does-not-fit') {
        throw new LLMError(
          `Categorization prompt exceeds the model's context window (${contextInfo.contextLength} tokens).`,
          overflowKind(contextInfo.contextLength),
        );
      }
      return client.generateWithUsage(options.baseUrl, options.model!.trim(), prompt, {
        stage: 'categorize',
        maxOutputTokens,
        contextWindow: contextInfo.contextLength,
        ...(ENFORCE_JSON_SCHEMA_ON_WIRE ? {
          responseFormat: 'json' as const,
          responseSchema: buildCategorizationSchema(batch),
        } : { responseFormat: 'text' as const }),
        schemaName: 'categorization',
        systemPrompt: CATEGORIZATION_SYSTEM_PROMPT,
        signal: options.signal,
      });
    },
    onValidatedResponse: (response, batch, sourceCharacters) => {
      const current = getBudgetContext(runtime, 'categorize');
      saveTokenBudgetProfile(tokenBudgetKey(current.identity), observeRequestUsage({
        profile: current.profile, messages: [], usage: response.usage && { ...response.usage, promptTokens: 0 },
        finished: true, usable: true, records: batch.length, sourceCharacters,
      }));
    },
    onProgress: options.onProgress,
    statementType: options.statementType,
    batchSize: contextInfo.contextLength
      ? deriveBatchSize(contextInfo.contextLength, budgetContext)
      : undefined,
    fitsBatch: contextInfo.contextLength
      ? (batch) => fitsCategorizationBatch(contextInfo.contextLength!, batch, options.statementType, getBudgetContext(runtime, 'categorize'))
      : undefined,
  }).catch((error: unknown) => {
    if (error instanceof LLMError && error.kind === 'cancelled') throw error;
    if (options.signal?.aborted) throw new LLMError('Categorization cancelled', 'cancelled', { cause: error });
    throw error;
  });
  assertActive();

  // Rules remember categories, not subtypes. A conflicting rule cannot establish a
  // different transaction purpose; the reviewer must resolve that disagreement.
  const txnsById = new Map(transactions.map((t) => [t.id, t]));
  return aiResults.map((result) => {
    if (result.classificationStatus === "unresolved") return result;
    const txn = txnsById.get(result.id);
    if (!txn) return result;
    const matchedRule = findMerchantRuleForTransaction(txn);
    if (!matchedRule?.activeCategoryId) return result;
    // A category rule cannot turn a fallback's placeholder subtype into confirmed evidence.
    if (!result.transactionSubType || result.source === 'keyword') return result;
    if (!isValidCombo(result.transactionSubType, matchedRule.activeCategoryId, txn.type, txn.sourceType)) {
      debugLog({ file: 'lib/categorization/aiCategorizer.ts', method: 'categorizeTransactions', sensitive: true }, 'MerchantRules: classification conflict', {
        id: result.id,
        modelSubtype: result.transactionSubType,
        ruleCategory: matchedRule.activeCategoryId,
      });
      return {
        id: result.id,
        classificationStatus: 'unresolved' as const,
        source: 'ai' as const,
        categoryConflict: true,
        reason: `The saved category ${Category.fromId(matchedRule.activeCategoryId)?.name ?? matchedRule.activeCategoryId} cannot be used with the suggested subtype ${formatSubType(result.transactionSubType)}. Check the subtype and category.`,
      };
    }
    debugLog({ file: 'lib/categorization/aiCategorizer.ts', method: 'categorizeTransactions', sensitive: true }, 'MerchantRules: applied override', {
      merchantKey: matchedRule.merchantKey,
      categoryId: matchedRule.activeCategoryId,
      overLLM: result.category,
    });
    return {
      ...result,
      category: matchedRule.activeCategoryId,
      confidence: 0.98,
      source: "rule" as const,
    };
  });
}

/**
 * Apply categorization results to transactions.
 * Sets confidence-based flags and preserves all existing metadata.
 */
export function applyCategorizationResults(
  transactions: Transaction[],
  results: CategorizationResult[]
): Transaction[] {
  const resultsMap = new Map(results.map((result) => [result.id, result]));

  return transactions.map((transaction) => {
    const result = resultsMap.get(transaction.id);
    if (!result || requiresManualClassification(transaction.reviewReasons)) {
      return transaction;
    }

    if (result.classificationStatus === "unresolved") {
      return transaction.cloneWith({
        ...reviewFlagsAfterClassification(transaction, { unresolved: true }),
        classificationIssue: { kind: result.categoryConflict ? 'category-conflict' : 'unresolved', message: result.reason ?? 'The model did not provide a classification reason.' },
      });
    }

    const resolvedCategory = Category.fromId(result.category) ?? transaction.category;
    const categorizedBy =
      result.source === "rule"
        ? CategorizedBy.Rule
        : result.source === "ai"
          ? CategorizedBy.AI
          : CategorizedBy.Keyword;

    // Classification is the subtype authority. A subtype is "inferred" when CLASSIFICATION did
    // not supply one (result.transactionSubType) — not when the transaction happened to carry
    // one. Pre-classification rows may carry a load-guaranteed default subtype (from fromJSON),
    // and that must NOT mask the fact that classification actually returned nothing.
    // Missing/keyword classifications receive an explicit inferred reason, independently
    // of the extraction confidence retained on the transaction.
    const wasInferred = !result.transactionSubType || result.source === 'keyword';
    const resolvedSubType =
      result.transactionSubType ?? transaction.transactionSubType ?? defaultSubtype(transaction.type).transactionSubType;

    return Transaction.fromJSON({
      ...transaction.toJSON(),
      category: resolvedCategory.id,
      categoryConfidence: result.confidence,
      ...reviewFlagsAfterClassification(transaction, {
        inferred: wasInferred,
        changed: resolvedSubType !== transaction.transactionSubType || resolvedCategory.id !== transaction.category.id,
        selfTransfer: resolvedSubType === "self_transfer",
        invalidCombination: !wasInferred && !isValidCombo(
          resolvedSubType, resolvedCategory.id, transaction.type, transaction.sourceType,
        ),
      }),
      categorizedBy,
      transactionSubType: resolvedSubType,
      llmConfidence: transaction.llmConfidence, // Keep extraction confidence; categorization has its own score.
      classificationIssue: result.classificationIssue,
    });
  });
}
