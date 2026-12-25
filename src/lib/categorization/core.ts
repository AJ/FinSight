import { categorizeTransaction } from "@/lib/categorizer";
import { debugLog, debugError } from '@/lib/utils/debug';
import { OutputLimitError } from "@/lib/llm/client";
import { isLLMError } from "@/lib/llm/types";
import { defaultSubtype } from "@/lib/classification/subtypeCategories";
import { TransactionType } from "@/models/TransactionType";
import { CategorizedBy } from "@/models/CategorizedBy";
import { hasHardReason, requiresManualClassification } from "@/lib/review/reviewReasons";
import {
  CategorizationProgress,
  CategorizationResult,
  CategorizationTransactionInput,
} from "./types";
import {
  buildCategorizationPrompt,
} from "./prompts";
import { validateCategorizationBatchResponse } from './batchContract';
import type { ClassificationIssue } from '@/models/Transaction';
import type { FinishReason, TokenUsage } from '@/lib/llm/types';

import type { StatementType } from "@/types/creditCard";

export const CATEGORIZATION_BATCH_SIZE = 20;
const NON_CATEGORIZABLE_CATEGORY_IDS = new Set(["transfer", "investment"]);

export function shouldSkipAICategorization(
  transaction: Pick<CategorizationTransactionInput, "categoryId" | "categorizedBy" | "reviewReasons" | "transactionSubType">
): boolean {
  const reasons = transaction.reviewReasons ?? [];
  // An explicit unresolved decision belongs to the reviewer, not a later AI pass.
  if (requiresManualClassification(reasons)) return true;
  return !!transaction.categoryId && !!transaction.transactionSubType &&
    NON_CATEGORIZABLE_CATEGORY_IDS.has(transaction.categoryId) &&
    (transaction.categorizedBy === CategorizedBy.Manual || transaction.categorizedBy === CategorizedBy.Rule) &&
    !hasHardReason(reasons);
}

export function categorizeByKeywords(
  transaction: Pick<CategorizationTransactionInput, "description" | "amount" | "type" | "transactionSubType" | "sourceType">
): string {
  // Keyword matching is subtype-constrained. Classification is the subtype authority, so a
  // transaction reaching this fallback (the LLM failure path) may carry no subtype — infer
  // one from direction via defaultSubtype, the same pattern the Transaction factories use.
  const direction = transaction.type === "credit" ? TransactionType.Credit : TransactionType.Debit;
  const subType =
    transaction.transactionSubType
    ?? defaultSubtype(direction).transactionSubType;
  return categorizeTransaction(transaction.description, subType, direction, transaction.sourceType);
}

export interface CategorizationCoreOptions {
  signal?: AbortSignal;
  generate: (prompt: string, batch: CategorizationTransactionInput[]) => Promise<string | { text: string; finishReason: FinishReason; usage?: TokenUsage }>;
  onProgress?: (progress: CategorizationProgress) => void;
  batchSize?: number;
  /**
   * Optional prompt-aware capacity check. When supplied, batches are filled in
   * source order until adding the next transaction would exceed its context
   * budget, rather than assuming every description has the same token cost.
   */
  fitsBatch?: (batch: CategorizationTransactionInput[]) => boolean;
  statementType?: StatementType;
  onValidatedResponse?: (response: Exclude<Awaited<ReturnType<CategorizationCoreOptions['generate']>>, string>, batch: CategorizationTransactionInput[], sourceCharacters: number) => void;
}

export function* packCategorizationBatches(
  transactions: CategorizationTransactionInput[],
  maxBatchSize: number,
  fitsBatch?: (batch: CategorizationTransactionInput[]) => boolean,
): Generator<CategorizationTransactionInput[]> {
  if (!fitsBatch) {
    yield* batchTransactions(transactions, maxBatchSize);
    return;
  }
  assertBatchSize(maxBatchSize);
  // Each validated response can change the estimated cost of the next one.
  // Wait for it before deciding how many of the remaining rows fit.
  for (let start = 0; start < transactions.length;) {
    const batch = [transactions[start++]];
    if (fitsBatch(batch)) {
      while (start < transactions.length && batch.length < maxBatchSize &&
          fitsBatch([...batch, transactions[start]])) {
        batch.push(transactions[start++]);
      }
    }
    yield batch;
  }
}

function assertBatchSize(batchSize: number): void {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new RangeError('Categorization batch size must be a positive safe integer.');
  }
}

export function batchTransactions<T>(
  transactions: T[],
  batchSize: number = CATEGORIZATION_BATCH_SIZE
): T[][] {
  assertBatchSize(batchSize);
  const batches: T[][] = [];
  for (let i = 0; i < transactions.length; i += batchSize) {
    batches.push(transactions.slice(i, i + batchSize));
  }
  return batches;
}

export async function runCategorizationCore(
  transactions: CategorizationTransactionInput[],
  options: CategorizationCoreOptions
): Promise<CategorizationResult[]> {
  options.signal?.throwIfAborted();
  if (transactions.length === 0) {
    return [];
  }

  const categorizableTransactions = transactions.filter(
    (transaction) => !shouldSkipAICategorization(transaction)
  );

  if (categorizableTransactions.length === 0) {
    return [];
  }

  const allResults: CategorizationResult[] = [];
  const batches = packCategorizationBatches(
    categorizableTransactions,
    options.batchSize ?? CATEGORIZATION_BATCH_SIZE,
    options.fitsBatch,
  );

  let batchNumber = 0;
  for (const batch of batches) {
    options.signal?.throwIfAborted();
    batchNumber++;

    options.onProgress?.({
      total: categorizableTransactions.length,
      processed: allResults.length,
      current: batch.length,
    });
    options.signal?.throwIfAborted();

    // `packCategorizationBatches` isolates a transaction that cannot fit even
    // by itself. Do not send that known-overflow request to the provider; the
    // same keyword fallback used for other non-cancellation failures preserves
    // a complete result set without a wasted call.
    if (options.fitsBatch && !options.fitsBatch(batch)) {
      debugLog({ file: 'lib/categorization/core.ts', method: 'runCategorizationCore' }, 'Categorizer', 'Batch exceeds the known context budget; using keyword fallback without an LLM call', {
        batchSize: batch.length,
      });
      for (const transaction of batch) {
        allResults.push({
          id: transaction.id,
          category: categorizeByKeywords(transaction),
          confidence: 0.3,
          source: 'keyword',
          classificationIssue: { kind: 'oversized', message: 'This transaction could not fit the model context; no classification request was sent.' },
        });
      }
      continue;
    }

    const prompt = buildCategorizationPrompt(batch, options.statementType);

    try {
      const response = await options.generate(prompt, batch);
      options.signal?.throwIfAborted();
      const text = typeof response === 'string' ? response : response.text;
      const truncated = typeof response !== 'string' && response.finishReason === 'length';
      const parsed = validateCategorizationBatchResponse(text, batch);
      if (typeof response !== 'string' && response.finishReason === 'stop' && parsed.issues.size === 0 && parsed.results.size === batch.length) {
        options.onValidatedResponse?.(response, batch, prompt.length);
      }

      for (const transaction of batch) {
        const result = truncated ? undefined : parsed.results.get(transaction.id);
        if (result) {
          allResults.push({
            ...result,
          });
        } else {
          // Preserve the distinction between omissions, invalid entries and
          // truncation. None is an explicit model decision to leave a purpose unresolved.
          const keywordCategory = categorizeByKeywords(transaction);
          const classificationIssue: ClassificationIssue = truncated
            ? { kind: 'truncated', message: 'The model reached its output limit before completing classification.' }
            : parsed.issues.get(transaction.id) ?? { kind: 'omitted', message: 'No classification returned for this transaction.' };
          debugLog({ file: 'lib/categorization/core.ts', method: 'runCategorizationCore', sensitive: true }, 'Categorizer', '[KEYWORD FALLBACK] batch succeeded but the model returned no valid entry for this row — keyword guess applied', {
            id: transaction.id,
            keywordCategory,
            issue: classificationIssue.kind,
          });
          allResults.push({
            id: transaction.id,
            category: keywordCategory,
            confidence: 0.3,
            source: "keyword",
            classificationIssue,
          });
        }
      }
    } catch (error) {
      // A user cancellation (abort) must propagate so the caller can stop the whole pipeline
      // instead of silently finishing on keyword fallback. Abort reasons need not
      // be provider-classified LLMErrors; the caller's signal is authoritative.
      if (options.signal?.aborted || (isLLMError(error) && error.kind === 'cancelled')
        || (error !== null && typeof error === 'object' && 'name' in error && error.name === 'AbortError')) {
        throw error;
      }
      debugError({ file: 'lib/categorization/core.ts', method: 'runCategorizationCore', sensitive: true }, 'Categorizer', `Batch ${batchNumber} failed:`, error);
      for (const transaction of batch) {
        allResults.push({
          id: transaction.id,
          category: categorizeByKeywords(transaction),
          confidence: 0.3,
          source: "keyword",
          classificationIssue: error instanceof OutputLimitError
            ? { kind: 'truncated', message: 'The model reached its output limit before completing classification.' }
            : { kind: 'failed', message: 'The classification request failed; no confirmed classification is available.' },
        });
      }
    }
  }

  options.signal?.throwIfAborted();
  options.onProgress?.({
    total: categorizableTransactions.length,
    processed: categorizableTransactions.length,
    current: 0,
  });

  options.signal?.throwIfAborted();
  return allResults;
}
