
import { debugError, debugSensitive } from '@/lib/utils/debug';
/**
 * Statement type detection.
 *
 * Analyzes normalized text and determines if it's a credit card or bank statement.
 * Returns type + confidence score.
 */

import { OutputLimitError } from '@/lib/llm/client';
import { getClient } from '@/lib/llm/index';
import { LLMError } from '@/lib/llm/types';
import type { LLMRuntimeConfig } from '@/lib/llm/types';
import { overflowKind, getBudgetContext } from '@/lib/llm/contextWindow';
import { prepareExtractionRequest } from '@/lib/llm/requestPreparation';
import { EXTRACTION_SYSTEM_PROMPT } from '@/lib/llm/prompts';
import { parseLLMJsonResponse } from '@/lib/utils/llm-response-parser';
import { TYPE_DETECTION_PROMPT, TYPE_DETECTION_SCHEMA } from './prompts';

export interface TypeDetectionResult {
  statementType: 'credit_card' | 'bank' | 'unknown';
  confidence: number;
  reason: string;
  bankName: string | null;
}

/**
 * Thrown when statement-type detection cannot settle on bank or credit card —
 * the model returned 'unknown', confidence was below threshold, or the response
 * was unreadable. This is a RECOVERABLE outcome, not a pipeline failure: the
 * upload UI catches it (via isManualTypeSelectionError) and re-prompts the user
 * to pick the type, after which detection is skipped because an explicit type
 * is supplied.
 */
export class ManualTypeSelectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManualTypeSelectionError';
  }
}

export function isManualTypeSelectionError(error: unknown): boolean {
  return error instanceof Error && error.name === 'ManualTypeSelectionError';
}

function normalizeTypeValue(type: unknown): 'credit_card' | 'bank' | 'unknown' {
  const normalized = String(type || '')
    .toLowerCase()
    .trim()
    .replace(/[\s-]+/g, '_');

  const typeMap: Record<string, 'credit_card' | 'bank' | 'unknown'> = {
    credit_card: 'credit_card',
    credit_card_statement: 'credit_card',
    cc: 'credit_card',
    card: 'credit_card',
    creditcard: 'credit_card',
    bank: 'bank',
    bank_statement: 'bank',
    savings: 'bank',
    current: 'bank',
    checking: 'bank',
    unknown: 'unknown',
  };

  return typeMap[normalized] || 'unknown';
}

export async function detectStatementType(
  normalizedText: string,
  llmConfig: LLMRuntimeConfig,
  signal?: AbortSignal,
  contextWindowTokens?: number,
): Promise<TypeDetectionResult> {
  const contextSlice = normalizedText.length > 1000
    ? `${normalizedText.slice(0, 500)}\n\n... [document truncated for brevity] ...\n\n${normalizedText.slice(-500)}`
    : normalizedText;

  const prepared = prepareExtractionRequest({
    systemPrompt: EXTRACTION_SYSTEM_PROMPT,
    prompt: TYPE_DETECTION_PROMPT.replace('{RAW_TEXT}', () => contextSlice),
    contextLimit: contextWindowTokens,
    context: getBudgetContext(llmConfig, 'type_detection'),
    // Leave room for type, confidence, issuer and a short explanation.
    output: { kind: 'fixed', tokens: 96 },
  });
  const { maxOutputTokens } = prepared.budget;

  // An input that cannot fit at all still needs the model capacity error.
  if (maxOutputTokens === 0) {
    throw new LLMError(
      `Type detection prompt exceeds the model's context window (${contextWindowTokens} tokens).`,
      overflowKind(contextWindowTokens),
    );
  }

  const incomplete = () => new ManualTypeSelectionError(
    'There was not enough room for a complete answer. Please select the statement type manually.',
  );
  if (prepared.budget.status === 'does-not-fit') throw incomplete();

  const client = getClient(llmConfig.provider);
  const { text: rawResponse, finishReason } = await client.generateWithUsage(
    llmConfig.baseUrl,
    llmConfig.model,
    prepared.prompt,
    { stage: 'type_detection', maxOutputTokens, contextWindow: contextWindowTokens, responseFormat: 'json', responseSchema: TYPE_DETECTION_SCHEMA, schemaName: 'statement_type', systemPrompt: prepared.systemPrompt, signal },
  ).catch(error => {
    if (error instanceof OutputLimitError) throw incomplete();
    throw error;
  });
  if (finishReason === 'length') throw incomplete();

  try {
    const parsed = parseLLMJsonResponse<{ type: string; confidence: number; reason?: string; bankName?: string }>(rawResponse);
    const normalizedType = normalizeTypeValue(parsed.type);

    const rawBank = parsed.bankName;
    const bankName = rawBank && rawBank.toLowerCase() !== 'unknown' ? rawBank : null;

    // 'unknown' is a legitimate model outcome — the prompt invites it when no
    // structural summary block is identifiable. Return it as-is; the pipeline
    // decides whether the confidence merits falling back to manual selection.
    //
    // Confidence must be a real number in [0, 1]. A missing or invalid value is
    // coerced to 0 — the lowest-confidence case — so the pipeline's 0.8 gate
    // rejects it. Returning undefined verbatim would make the gate evaluate
    // `undefined < 0.8`, which is false (NaN), and silently bypass the gate.
    const rawConfidence = parsed.confidence;
    const confidence =
      typeof rawConfidence === 'number' &&
      Number.isFinite(rawConfidence) &&
      rawConfidence >= 0 &&
      rawConfidence <= 1
        ? rawConfidence
        : 0;

    return {
      statementType: normalizedType,
      confidence,
      reason: parsed.reason || '',
      bankName,
    };
  } catch {
    // The reply could not be interpreted. The upload flow asks the user to select the type.
    const origin = { file: 'lib/parsers/typeDetection.ts', method: 'detectStatementType' };
    debugError(origin, "Could not read the model's statement-type response; manual selection required.");
    debugSensitive(origin, 'Raw statement-type response', rawResponse);
    throw new ManualTypeSelectionError(
      "Type detection could not read the model's response. Please select the statement type manually.",
    );
  }
}
