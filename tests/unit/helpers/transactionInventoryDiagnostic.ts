
import { debugInfo, debugSensitive } from '@/lib/utils/debug';
import { isLLMError } from '@/lib/llm/types';
import { getClient } from '@/lib/llm';
import type { JSONSchema, LLMRuntimeConfig } from '@/lib/llm/types';
import { getBudgetContext } from '@/lib/llm/contextWindow';
import { prepareExtractionRequest } from '@/lib/llm/requestPreparation';
import { parseLLMJsonResponse } from '@/lib/utils/llm-response-parser';
import { formatCreditCardTransactionInput, numberStatementLines, transactionSourceReferences } from '@/lib/parsers/lineNumbering';
import type { StatementTableInfo } from '@/lib/parsers/extraction/extractionTypes';

const SYSTEM_PROMPT = 'Identify every transaction occurrence in the numbered source. Return JSON containing only startLines: an array of integer line numbers, one integer per transaction, in source order. Use the first source line of a wrapped transaction; do not list its continuation lines separately. Include all debits AND credits: purchases, refunds, salary, deposits, payments, transfers, fees, taxes and interest. Identical purchases on different rows are separate occurrences. Exclude headings, opening/closing balances, totals, rewards summaries, offers and payment instructions. Use actual printed line prefixes. Inspect the entire source. Do not extract financial fields.';
const STAGE = 'pdf_transaction_inventory_diagnostic';
const INVENTORY_SCHEMA: JSONSchema = {
  type: 'object', properties: { startLines: { type: 'array', items: { type: 'integer', minimum: 1 } } },
  required: ['startLines'], additionalProperties: false,
};

export function isTransactionInventoryDiagnosticEnabled(): boolean {
  return process.env.NODE_ENV === 'development'
    && process.env.NEXT_PUBLIC_PDF_TRANSACTION_INVENTORY_DIAGNOSTIC === 'true';
}

/** Structural checks only. A valid inventory is still a model interpretation. */
export function validateInventoryReferences(value: unknown, eligible: ReadonlySet<number>): number[] {
  if (!value || typeof value !== 'object' || !('startLines' in value) || !Array.isArray(value.startLines)) {
    throw new Error('Inventory must contain a startLines array');
  }
  const references: number[] = [];
  for (const reference of value.startLines) {
    if (typeof reference !== 'number' || !Number.isSafeInteger(reference) || !eligible.has(reference)
      || references.includes(reference)) {
      throw new Error('Inventory contains an invalid, repeated or non-body source reference');
    }
    references.push(reference);
  }
  return references.sort((a, b) => a - b);
}

/** Opt-in experiment. Never adds rows, changes verification or retries generation. */
export async function runTransactionInventoryDiagnostic(input: {
  source: string;
  statementType: 'bank' | 'credit_card';
  tables: StatementTableInfo[];
  rows: readonly { sourceLine?: number }[];
  runtime: LLMRuntimeConfig;
  contextWindowTokens?: number;
  signal?: AbortSignal;
  runId: string;
}): Promise<void> {
  if (!isTransactionInventoryDiagnosticEnabled()) return;
  input.signal?.throwIfAborted();
  const started = Date.now();
  let requests = 0;
  const log = (details: Record<string, unknown>) => debugInfo({ file: 'tests/unit/helpers/transactionInventoryDiagnostic.ts', method: 'runTransactionInventoryDiagnostic' }, 'PDF transaction inventory diagnostic',
    JSON.stringify({ runId: input.runId, ...details, requests, elapsedMilliseconds: Date.now() - started }));
  try {
    const lines = input.source.split('\n');
    const eligible = transactionSourceReferences(lines, 0, lines.length - 1, input.tables.map(table => table.headerLineIndex));
    const numbered = input.statementType === 'credit_card'
      ? formatCreditCardTransactionInput(input.source, input.tables) : numberStatementLines(input.source);
    const prepared = prepareExtractionRequest({
      context: getBudgetContext(input.runtime, STAGE), contextLimit: input.contextWindowTokens,
      taskOutputCap: 4096,
      systemPrompt: SYSTEM_PROMPT, prompt: numbered,
      // Reserve a formatted reference for every eligible line, including prose.
      // This is a response upper bound, not an estimate of transaction count.
      output: { kind: 'records', records: eligible.size, sourceCharacters: numbered.length,
        recordCharacters: String(lines.length).length + 12, envelopeCharacters: 32 },
    });
    const { budget } = prepared;
    if (budget.status !== 'fits') {
      log({ status: 'inconclusive', reason: budget.status === 'capacity-unknown' ? 'Model context capacity is unknown' : 'Full source and inventory do not fit the request budget' });
      return;
    }
    requests++;
    const result = await getClient(input.runtime.provider).generateWithUsage(
      input.runtime.baseUrl, input.runtime.model, prepared.prompt,
      { stage: STAGE, systemPrompt: prepared.systemPrompt, responseFormat: 'json',
        responseSchema: INVENTORY_SCHEMA, schemaName: STAGE, temperature: 0,
        maxOutputTokens: budget.maxOutputTokens, contextWindow: input.contextWindowTokens,
        maxAttempts: 1, timeout: 120000, signal: input.signal },
    );
    input.signal?.throwIfAborted();
    if (result.finishReason !== 'stop') {
      log({ status: 'inconclusive', reason: 'Inventory generation did not finish normally', finishReason: result.finishReason });
      return;
    }
    const inventory = validateInventoryReferences(parseLLMJsonResponse(result.text), eligible);
    const extracted = input.rows.flatMap(row => typeof row.sourceLine === 'number'
      && Number.isSafeInteger(row.sourceLine) && eligible.has(row.sourceLine) ? [row.sourceLine] : []);
    const extractedSet = new Set(extracted);
    const inventorySet = new Set(inventory);
    log({ status: 'complete', inventoryCount: inventory.length, extractedCount: input.rows.length,
      inventoryStartLines: inventory, extractedStartLines: extracted,
      inventoryOnlyStartLines: inventory.filter(reference => !extractedSet.has(reference)),
      extractionOnlyStartLines: [...extractedSet].filter(reference => !inventorySet.has(reference)),
      invalidExtractedReferenceCount: input.rows.length - extracted.length,
      repeatedExtractedReferenceCount: extracted.length - extractedSet.size,
      interpretation: 'Reference differences are diagnostic discrepancies, not confirmed missing transactions.',
      usage: result.usage });
  } catch (error: unknown) {
    input.signal?.throwIfAborted();
    log({ status: 'inconclusive', reason: 'Inventory diagnostic failed',
      failureKind: isLLMError(error) ? error.kind : undefined });
    debugSensitive({ file: 'tests/unit/helpers/transactionInventoryDiagnostic.ts', method: 'runTransactionInventoryDiagnostic' },
      'inventory error details', { runId: input.runId, error });
  }
}
