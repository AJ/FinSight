/**
 * Retry engine with failure context.
 *
 * Retries LLM calls with validation feedback injected into the prompt.
 * Each retry tells the LLM exactly what was wrong with its previous output.
 */

import { parseLLMJsonResponse } from '@/lib/utils/llm-response-parser';
import { getClient } from '@/lib/llm/index';
import { LLMError } from '@/lib/llm/types';
import type { LLMRuntimeConfig, JSONSchema } from '@/lib/llm/types';
import { getBudgetContext, observeRequestUsage,
  tokenBudgetKey, schemaOutputDemand, overflowKind, type OutputDemand } from '@/lib/llm/contextWindow';
import { prepareExtractionRequest } from '@/lib/llm/requestPreparation';
import { saveTokenBudgetProfile } from '@/lib/llm/client';
import { EXTRACTION_SYSTEM_PROMPT } from '@/lib/llm/prompts';
import { debugLog, debugWarn, debugSensitive } from '@/lib/utils/debug';
import { describeValidationMessages } from './extractionDiagnostics';
import { logCurrencyEvidence, type CurrencyTrace } from './currencyEvidence';
import { readTransactionOmissions, type ReportedTransactionOmission } from './transactionOmissions';

export interface RetryConfig {
  /** Only a parsed final reply can be repaired. The same validator must accept the replacement. */
  finalValidationFallback?: (parsed: unknown) => { data: unknown; warning: string } | undefined;
  diagnosticRunId?: string;
  currencyTrace?: CurrencyTrace;
  maxRetries: number;
  stage: string;
  contextWindowTokens?: number;
  // Required: retryEngine always runs in json mode, and json mode requires a schema (the
  // adapter guard enforces the pairing). Each stage supplies its own shape.
  responseSchema: JSONSchema;
  schemaName: string;
  onValidationFailure?: (parsed: unknown, errors: string[]) => void;
  signal?: AbortSignal;
  llmConfig: LLMRuntimeConfig;
  outputDemand?: OutputDemand;
}

export interface RetryResult<T> {
  success: boolean;
  data: T | null;
  errors: string[];
  warnings: string[];
  attempts: number;
  debugInfo?: unknown;
  reportedOmissions?: ReportedTransactionOmission[];
  /**
   * True when the pre-flight guard detected that the prompt (system + stage + input
   * buffer) already meets/exceeds the model's context window. Callers use this to
   * distinguish overflow (doomed call, no point retrying) from validation failures.
   * Set when the common decision leaves no generation room before dispatch.
   */
  contextOverflow?: boolean;
  /**
   * True when the server reported finish_reason "length": the model hit its
   * output-token cap mid-generation. The response is truncated regardless of
   * whether a JSON prefix could be salvaged, and retrying the same prompt at
   * the same size is doomed — callers must shrink the work (split the chunk)
   * or fail loudly. Set on the first truncated response; the loop stops there.
   */
  outputTruncated?: boolean;
  /** Planning could not reserve the expected complete answer; no generation was sent. */
  needsSmallerRequest?: boolean;
}

export interface ValidationResult<T> {
  valid: boolean;
  errors: string[];
  warnings: string[];
  data: T | null;
}

export async function runWithRetry<T>(
  basePrompt: string,
  normalizedText: string,
  validateFn: (data: unknown) => ValidationResult<T>,
  config: RetryConfig
): Promise<RetryResult<T>> {
  const errors: string[] = [];
  let lastRawOutput: string | null = null;
  let lastParsedData: T | null = null;
  let lastValidationWarnings: string[] = [];
  let lastDebugInfo: unknown;
  let contextOverflow = false;
  let outputTruncated = false;
  let attemptsMade = 0;
  let needsSmallerRequest = false;
  const reportedOmissions: ReportedTransactionOmission[] = [];
  const omissionWarnings = new Set<string>();
  const work = { runId: config.diagnosticRunId, ...config.currencyTrace,
    workId: config.currencyTrace?.workId ?? `${config.stage}-${crypto.randomUUID()}` };
  let cause = work.cause ?? 'initial';
  let lastTrace: CurrencyTrace = work;

  const client = getClient(config.llmConfig.provider);
  const sourcePrompt = basePrompt === '{RAW_TEXT}' ? normalizedText : basePrompt;
  const demand = config.outputDemand ?? schemaOutputDemand(config.responseSchema);

  for (let attempt = 1; attempt <= config.maxRetries; attempt++) {
    // Capture why this attempt started before a failure sets the next cause.
    const trace = { ...work, stage: config.stage, cause, attempt, generationId: `${work.workId}:attempt-${attempt}` };
    lastTrace = trace;
    try {
      config.signal?.throwIfAborted();
      const budgetContext = getBudgetContext(config.llmConfig, config.stage, 0, undefined, config.currencyTrace?.runId);
      const prepared = prepareExtractionRequest({
        systemPrompt: EXTRACTION_SYSTEM_PROMPT, prompt: sourcePrompt,
        context: budgetContext, contextLimit: config.contextWindowTokens, output: demand,
        feedback: lastRawOutput === null ? undefined : { errors, previousOutput: lastRawOutput, attempt },
      });

      if (attempt === 1 && (config.stage === 'cc_transactions' || config.stage === 'bank_transactions')) {
        debugLog({ file: 'lib/parsers/retryEngine.ts', method: 'runWithRetry', sensitive: true }, `${config.stage}: prepared source input`, trace, normalizedText);
      }

      // Context-aware output budget on the FULL input actually sent (system prompt +
      // stage prompt). Recomputed per attempt — retry prompts are larger (previous output
      // + validation errors appended), so the budget shrinks.
      //   undefined → context unknown, skip guard, omit maxOutputTokens
      //   0         → full input already ≥ context window → OVERFLOW, bail
      //   > 0       → output budget to pass as maxOutputTokens
      const { budget: decision, prompt, systemPrompt } = prepared;
      const maxOutputTokens = decision.maxOutputTokens;
      const requestLog = { ...trace,
        feedbackCharacters: prompt.length - sourcePrompt.length, ...decision };
      if (decision.status === 'does-not-fit') {
        // Pre-flight overflow: the prompt does not fit the context window. Retrying
        // with an even larger prompt cannot help — record a classified LLMError and bail.
        needsSmallerRequest = maxOutputTokens !== undefined && maxOutputTokens > 0;
        contextOverflow = !needsSmallerRequest;
        const overflow = new LLMError(
          needsSmallerRequest ? `Expected complete extraction exceeds the available output budget (${config.contextWindowTokens} token context).`
            : `Input text exceeds the model's context window (${config.contextWindowTokens} tokens).`,
          overflowKind(config.contextWindowTokens),
        );
        errors.length = 0;
        errors.push(overflow.message);
        debugWarn({ file: 'lib/parsers/retryEngine.ts', method: 'runWithRetry' }, `${config.stage}: pre-flight rejected`, { ...requestLog, generationSent: false, generationAttempts: attemptsMade });
        break;
      }

      attemptsMade = attempt;
      debugLog({ file: 'lib/parsers/retryEngine.ts', method: 'runWithRetry' }, `${config.stage}: request budget`, requestLog);
      debugLog({ file: 'lib/parsers/retryEngine.ts', method: 'runWithRetry' }, `${config.stage}: generation started`, trace);
      const { text: rawResponse, finishReason, usage } = await client.generateWithUsage(
        config.llmConfig.baseUrl,
        config.llmConfig.model,
        prompt,
        { stage: config.stage, diagnostics: trace, budgetSessionId: config.currencyTrace?.runId, maxOutputTokens, contextWindow: config.contextWindowTokens, responseFormat: 'json', responseSchema: config.responseSchema, schemaName: config.schemaName, systemPrompt, signal: config.signal },
      );
      config.signal?.throwIfAborted();
      lastRawOutput = rawResponse;
      debugLog({ file: 'lib/parsers/retryEngine.ts', method: 'runWithRetry' }, `${config.stage}: response received`, { ...trace, finishReason });
      debugSensitive({ file: 'lib/parsers/retryEngine.ts', method: 'runWithRetry', sensitive: true }, `${config.stage}: raw response`, { ...trace, response: rawResponse });

      // Output truncation (finish_reason "length"): the generation was cut at
      // the cap. Retry-same-size is doomed, and a repaired JSON prefix must
      // never count as success — that is the silent-partial-import bug. Stop
      // immediately and let the caller shrink the work.
      if (finishReason === 'length') {
        outputTruncated = true;
        errors.length = 0;
        errors.push('Output truncated: the model hit its output-token cap before finishing the JSON');
        debugWarn({ file: 'lib/parsers/retryEngine.ts', method: 'runWithRetry' }, `${config.stage}: output truncated`, { ...trace, willRetrySameRange: false });
        break;
      }

      let parsed: T;
      try {
        parsed = parseLLMJsonResponse(rawResponse);
        lastParsedData = parsed;

        if (config.stage === 'cc_transactions' || config.stage === 'bank_transactions') {
          const rows = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' && 'transactions' in parsed
            ? parsed.transactions : undefined;
          if (Array.isArray(rows)) logCurrencyEvidence(`${config.stage}: parsed`, rows, trace);
          const anyParsed = parsed as Record<string, unknown> & { _debug?: unknown };
          debugLog({ file: 'lib/parsers/retryEngine.ts', method: 'runWithRetry', sensitive: true }, config.stage, 'Parsed transaction response keys:', Object.keys(anyParsed));
          if (anyParsed._debug) {
          debugLog({ file: 'lib/parsers/retryEngine.ts', method: 'runWithRetry', sensitive: true }, `${config.stage}: transaction extraction debug`, anyParsed._debug);
            lastDebugInfo = anyParsed._debug;
            delete anyParsed._debug;
          } else {
            lastDebugInfo = undefined;
          }
          const omissionInfo = readTransactionOmissions(anyParsed._debug ?? lastDebugInfo);
          reportedOmissions.push(...omissionInfo.omissions);
          omissionInfo.warnings.forEach(warning => omissionWarnings.add(warning));
        }
      } catch (parseErr: unknown) {
        cause = 'json-retry';
        debugWarn({ file: 'lib/parsers/retryEngine.ts', method: 'runWithRetry' }, `${config.stage}: could not parse model response as JSON`,
          { ...trace, retryAvailable: attempt < config.maxRetries });
        // Truncation with finish_reason reported is caught above before parsing
        // reaches here; this branch is a plain malformed-response retry.
        errors.length = 0;
        errors.push(`Invalid JSON: ${parseErr instanceof Error ? parseErr.message : 'Unknown error'}`);
        debugWarn({ file: 'lib/parsers/retryEngine.ts', method: 'runWithRetry', sensitive: true }, `${config.stage}: JSON parsing failed`, { ...trace, retryAvailable: attempt < config.maxRetries, errors: [...errors] });
        continue;
      }

      let validationResult = validateFn(parsed);
      if (!validationResult.valid && attempt === config.maxRetries) {
        const fallback = config.finalValidationFallback?.(parsed);
        if (fallback) {
          const checked = validateFn(fallback.data);
          if (checked.valid) {
            validationResult = { ...checked, warnings: [...checked.warnings, fallback.warning] };
          }
        }
      }

      if (validationResult.valid) {
        const data = validationResult.data;
        const rows: unknown = data && typeof data === 'object' && 'transactions' in data ? data.transactions : undefined;
        const profile = getBudgetContext(config.llmConfig, config.stage, 0, undefined, config.currencyTrace?.runId);
        const hasOmissions = reportedOmissions.length > 0;
        saveTokenBudgetProfile(tokenBudgetKey(profile.identity), observeRequestUsage({
          profile: profile.profile, messages: [], usage: usage ? { promptTokens: 0, completionTokens: usage.completionTokens } : undefined,
          finished: finishReason === 'stop', usable: !hasOmissions,
          records: Array.isArray(rows) ? rows.length : 1, sourceCharacters: normalizedText.length, sessionId: config.currencyTrace?.runId,
        }));
        if (config.stage === 'cc_transactions' || config.stage === 'bank_transactions') {
          const data = validationResult.data;
          const rows = Array.isArray(data) ? data : data && typeof data === 'object' && 'transactions' in data
            ? data.transactions : undefined;
          if (Array.isArray(rows)) logCurrencyEvidence(`${config.stage}: validated`, rows, trace);
        }
        debugLog({ file: 'lib/parsers/retryEngine.ts', method: 'runWithRetry' }, `${config.stage}: work completed`, { ...trace, success: true, generationAttempts: attempt, retryAttempts: Math.max(0, attempt - 1) });
        if (validationResult.warnings.length) debugWarn({ file: 'lib/parsers/retryEngine.ts', method: 'runWithRetry', sensitive: true }, `${config.stage}: validation warnings`, { ...trace,
          warnings: describeValidationMessages(validationResult.warnings, parsed) });
        if (config.stage === 'cc_summary' || config.stage === 'bank_summary') {
          debugLog({ file: 'lib/parsers/retryEngine.ts', method: 'runWithRetry', sensitive: true }, `${config.stage}: extracted summary`, validationResult.data);
        }
        if (config.stage === 'cc_transactions' || config.stage === 'bank_transactions') {
          debugLog({ file: 'lib/parsers/retryEngine.ts', method: 'runWithRetry', sensitive: true }, `${config.stage}: extracted transactions`, validationResult.data);
        }
        return {
          success: true,
          data: validationResult.data,
          errors: [],
          warnings: [...validationResult.warnings, ...omissionWarnings],
          attempts: attempt,
          debugInfo: lastDebugInfo,
          reportedOmissions,
        };
      }

      config.onValidationFailure?.(parsed, validationResult.errors);

      errors.length = 0;
      errors.push(...validationResult.errors);
      lastValidationWarnings = validationResult.warnings;
      cause = 'validation-retry';
      const returnedRows = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object'
        && 'transactions' in parsed ? parsed.transactions : undefined;
      debugWarn({ file: 'lib/parsers/retryEngine.ts', method: 'runWithRetry' }, 'validation rejected response',
        { ...trace, errorCount: validationResult.errors.length, retryAvailable: attempt < config.maxRetries,
          ...(Array.isArray(returnedRows) ? { transactionCount: returnedRows.length } : {}) });

      debugWarn({ file: 'lib/parsers/retryEngine.ts', method: 'runWithRetry', sensitive: true }, `${config.stage}: validation failed`, { ...trace, retryAvailable: attempt < config.maxRetries,
        errors: describeValidationMessages(validationResult.errors, parsed) });
    } catch (extractErr: unknown) {
      if (config.signal?.aborted || (extractErr instanceof LLMError && extractErr.kind === 'cancelled')
        || (extractErr !== null && typeof extractErr === 'object' && 'name' in extractErr && extractErr.name === 'AbortError')) {
        debugLog({ file: 'lib/parsers/retryEngine.ts', method: 'runWithRetry' }, `${config.stage}: work cancelled`, { ...trace, generationAttempts: attemptsMade });
        throw extractErr;
      }
      // The client already owns transport retries. Once it throws, do not start
      // another request or build validation feedback from absent/stale output.
      // JSON/validation failures with actual output are handled above instead.
      errors.length = 0;
      const msg = extractErr instanceof Error ? extractErr.message : 'Unknown error';
      // The upload screen also handles file errors. Add connection advice
      // here while the provider's failure type is still available.
      const hint = extractErr instanceof LLMError &&
        (extractErr.kind === 'server-unreachable' || extractErr.kind === 'model-missing')
        ? ' Check your AI server connection and selected model in Settings → AI Connection.'
        : '';
      errors.push(`LLM call failed: ${msg}${hint}`);
      debugWarn({ file: 'lib/parsers/retryEngine.ts', method: 'runWithRetry' }, 'generation failed',
        { ...trace, retryAvailable: false, kind: extractErr instanceof LLMError ? extractErr.kind : 'unknown' });
      debugWarn({ file: 'lib/parsers/retryEngine.ts', method: 'runWithRetry', sensitive: true }, `${config.stage}: generation failed`, { ...trace, retryAvailable: false, errors });
      break;
    }
  }

  debugLog({ file: 'lib/parsers/retryEngine.ts', method: 'runWithRetry' }, `${config.stage}: work completed`, { ...lastTrace, success: false, generationAttempts: attemptsMade,
    retryAttempts: Math.max(0, attemptsMade - 1), preflightRejected: contextOverflow || needsSmallerRequest, outputTruncated });
  return {
    success: false,
    data: lastParsedData,
    errors,
    warnings: [...lastValidationWarnings, ...omissionWarnings],
    attempts: attemptsMade,
    debugInfo: lastDebugInfo,
    reportedOmissions,
    contextOverflow,
    outputTruncated,
    needsSmallerRequest,
  };
}
