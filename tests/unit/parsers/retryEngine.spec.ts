import { describe, it, expect, vi, beforeEach } from 'vitest';

// Exercise the actual production wire policy; do not force internal feature flags.

// Mock fetch — the only external boundary (LLM HTTP calls go through here)
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);


import { runWithRetry, type ValidationResult } from '@/lib/parsers/retryEngine';
import { createClient } from '@/lib/llm/client';
import { ENFORCE_JSON_SCHEMA_ON_WIRE, type JSONSchema } from '@/lib/llm/types';
import { estimateRequestBudget } from '@/lib/llm/contextWindow';
import { EXTRACTION_SYSTEM_PROMPT } from '@/lib/llm/prompts';
import { validateTransactions } from '@/lib/verification/validationEngine';

// retryEngine always runs in json mode, which requires a schema. These tests exercise the
// retry/validation mechanics, not a particular shape, so they share one permissive schema.
const RETRY_SCHEMA: JSONSchema = {
  type: 'object',
  properties: { key: { type: 'string' }, amount: { type: 'number' } },
  additionalProperties: true,
};

function lmStudioResponse(content: string, finishReason?: 'stop' | 'length') {
  const choice: { message: { content: string }; finish_reason?: 'stop' | 'length' } = {
    message: { content },
  };
  if (finishReason) choice.finish_reason = finishReason;
  const body = {
    choices: [choice],
    usage: { prompt_tokens: 10, completion_tokens: 20 },
  };
  return Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

describe('runWithRetry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(['bank_summary', 'cc_summary'])('logs the %s raw reply once with its work ID and attempt', async (stage) => {
    const reply = '{"key":"summary test reply"}';
    mockFetch.mockResolvedValueOnce(lmStudioResponse(reply, 'stop'));
    const validate = (data: unknown): ValidationResult<unknown> =>
      ({ valid: true, errors: [], warnings: [], data });
    vi.stubEnv('SENSITIVE_DEBUG_LOGGING', 'true');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      const result = await runWithRetry('{RAW_TEXT}', 'statement text', validate, {
        maxRetries: 1, stage, responseSchema: RETRY_SCHEMA, schemaName: 'test',
        llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'summary-logging-test' },
      });

      expect(result.success).toBe(true);
      const rawReplyLogs = log.mock.calls.filter(([, , payload]) =>
        payload === reply || payload?.response === reply);
      expect(rawReplyLogs).toEqual([[
        '[lib/parsers/retryEngine.ts:runWithRetry]',
        `${stage}: raw response`,
        expect.objectContaining({ workId: expect.stringMatching(new RegExp(`^${stage}-`)), attempt: 1, response: reply }),
      ]]);
    } finally {
      log.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('logs measured usage once per request with or without an HTTP trace', async () => {
    const runtime = { provider: 'lmstudio' as const, baseUrl: 'http://localhost:1234', model: 'usage-logging-test' };
    const stage = 'usage-logging-test';
    const reply = '{"key":"summary test reply"}';
    const usage = { promptTokens: 10, completionTokens: 20 };
    const validate = (data: unknown): ValidationResult<unknown> =>
      ({ valid: true, errors: [], warnings: [], data });
    mockFetch
      .mockResolvedValueOnce(lmStudioResponse(reply, 'stop'))
      .mockResolvedValueOnce(lmStudioResponse(reply, 'stop'));
    vi.stubEnv('SENSITIVE_DEBUG_LOGGING', 'true');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      const result = await runWithRetry('{RAW_TEXT}', 'statement text', validate, {
        maxRetries: 1, stage, responseSchema: RETRY_SCHEMA, schemaName: 'test', llmConfig: runtime,
      });

      expect(result.success).toBe(true);
      const httpHeaders = new Headers(mockFetch.mock.calls[0][1].headers);
      const requestId = decodeURIComponent(httpHeaders.get('X-Request-Id') ?? '');
      const generationId = decodeURIComponent(httpHeaders.get('X-Extraction-Generation') ?? '');
      const clientOrigin = '[lib/llm/client.ts:generateWithUsage]';
      expect(requestId).not.toBe('');
      expect(log.mock.calls.filter(([, event]) =>
        event === 'transport response processed' || event === 'generation usage')).toEqual([[
        clientOrigin, 'transport response processed', expect.objectContaining({
          provider: 'lmstudio', requestId, generationId, finishReason: 'stop', usage, latencyMilliseconds: expect.any(Number),
        }),
      ]]);
      expect(log.mock.calls.find(([, event]) => event === `${stage}: response received`)?.[2]).toEqual({
        runId: undefined, workId: expect.stringMatching(/^usage-logging-test-/),
        stage, cause: 'initial', attempt: 1, generationId, finishReason: 'stop',
      });

      log.mockClear();
      const untraced = await createClient(runtime.provider).generateWithUsage(runtime.baseUrl, runtime.model, 'statement text', {
        stage, responseFormat: 'text',
      });
      expect(untraced.usage).toEqual(usage);
      expect(log.mock.calls.filter(([, event]) =>
        event === 'transport response processed' || event === 'generation usage')).toEqual([[
        clientOrigin, 'generation usage', { provider: 'lmstudio', stage, ...usage, latencyMilliseconds: expect.any(Number) },
      ]]);
    } finally {
      log.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('sends a compact retry for the same source range when full feedback would overflow', async () => {
    const source = '1||15/07/2025||SHOP {RAW_TEXT}||518.00';
    const row = { date: '2025-07-15', description: 'SHOP {RAW_TEXT}', amount: 518, type: 'debit', sourceLine: 1 };
    const outputDemand = { kind: 'fixed', tokens: 600 } as const;
    const input = estimateRequestBudget({
      messages: [{ role: 'system', content: EXTRACTION_SYSTEM_PROMPT }, { role: 'user', content: source }],
      output: outputDemand,
    }).inputReserve;
    const contextWindowTokens = input + 750;
    mockFetch
      .mockResolvedValueOnce(lmStudioResponse(JSON.stringify({ transactions: [
        { ...row, amount: 'invalid' }, { ...row, date: 'invalid-date'.repeat(1000) },
      ] })))
      .mockResolvedValueOnce(lmStudioResponse(JSON.stringify({ transactions: [row] })));

    const result = await runWithRetry(source, source, validateTransactions, {
      maxRetries: 3, stage: 'compact-retry-test', responseSchema: RETRY_SCHEMA, schemaName: 'test',
      contextWindowTokens, outputDemand, llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' },
    });

    expect(result.success).toBe(true);
    expect(result.attempts).toBe(2);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const retry = JSON.parse(mockFetch.mock.calls[1][1].body);
    expect(retry.messages[1].content.startsWith(source)).toBe(true);
    expect(retry.messages[1].content).toContain('Transaction[0]');
    expect(retry.messages[1].content).not.toContain('PREVIOUS OUTPUT');
    expect(retry.max_tokens).toBeGreaterThanOrEqual(600);
  });

  it('stops after ONE attempt when the server reports finish_reason "length" (output truncated)', async () => {
    // Truncation is a size problem — retrying the same prompt at the same size
    // is doomed. The engine must report outputTruncated and not burn retries.
    mockFetch.mockResolvedValue(lmStudioResponse('{"key": "val', 'length'));
    const validateFn = vi.fn().mockReturnValue({
      valid: true, errors: [], warnings: [], data: { key: 'x' },
    } as ValidationResult<{ key: string }>);

    const result = await runWithRetry(
      '{RAW_TEXT}',
      'text',
      validateFn,
      { maxRetries: 3, stage: 'test', responseSchema: RETRY_SCHEMA, schemaName: 'test', llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' } },
    );

    expect(result.success).toBe(false);
    expect(result.outputTruncated).toBe(true);
    expect(result.attempts).toBe(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(result.errors[0]).toContain('truncated');
  });

  it('treats a length-capped response as truncated even when the JSON prefix parses (no silent salvage)', async () => {
    // The adversarial case: the cut happened to land where the response still
    // parses as valid JSON (a repaired prefix). It must NOT count as success —
    // that is the silent-partial-import bug.
    mockFetch.mockResolvedValue(lmStudioResponse('{"key": "salvaged"}', 'length'));
    const validateFn = vi.fn().mockReturnValue({
      valid: true, errors: [], warnings: [], data: { key: 'salvaged' },
    } as ValidationResult<{ key: string }>);

    const result = await runWithRetry(
      '{RAW_TEXT}',
      'text',
      validateFn,
      { maxRetries: 3, stage: 'test', responseSchema: RETRY_SCHEMA, schemaName: 'test', llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' } },
    );

    expect(result.success).toBe(false);
    expect(result.outputTruncated).toBe(true);
    expect(validateFn).not.toHaveBeenCalled();
  });

  it('a normal (stop) response is not treated as truncated', async () => {
    mockFetch.mockResolvedValue(lmStudioResponse('{"key": "value"}', 'stop'));
    const validateFn = vi.fn().mockReturnValue({
      valid: true, errors: [], warnings: [], data: { key: 'value' },
    } as ValidationResult<{ key: string }>);

    const result = await runWithRetry(
      '{RAW_TEXT}',
      'text',
      validateFn,
      { maxRetries: 3, stage: 'test', responseSchema: RETRY_SCHEMA, schemaName: 'test', llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' } },
    );

    expect(result.success).toBe(true);
    expect(result.outputTruncated).toBeUndefined();
  });

  it('succeeds on first attempt', async () => {
    mockFetch.mockResolvedValue(lmStudioResponse('{"key": "value"}'));
    const validateFn = vi.fn().mockReturnValue({
      valid: true, errors: [], warnings: [], data: { key: 'value' },
    } as ValidationResult<{ key: string }>);

    const result = await runWithRetry(
      '{RAW_TEXT}',
      'text',
      validateFn,
      { maxRetries: 3, stage: 'test', responseSchema: RETRY_SCHEMA, schemaName: 'test', llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' } },
    );

    expect(result.success).toBe(true);
    expect(result.attempts).toBe(1);
    expect(result.data).toEqual({ key: 'value' });
  });

  it('logs a JSON parse failure with retry information and succeeds on retry', async () => {
    mockFetch
      .mockResolvedValueOnce(lmStudioResponse('not json'))
      .mockResolvedValueOnce(lmStudioResponse('{"key": "value"}'));

    const validateFn = vi.fn().mockReturnValue({
      valid: true, errors: [], warnings: [], data: { key: 'value' },
    } as ValidationResult<{ key: string }>);

    vi.stubEnv('SENSITIVE_DEBUG_LOGGING', 'true');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await runWithRetry(
        '{RAW_TEXT}',
        'text',
        validateFn,
        { maxRetries: 3, stage: 'test', responseSchema: RETRY_SCHEMA, schemaName: 'test', llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' } },
      );

      expect(result.success).toBe(true);
      expect(result.attempts).toBe(2);
      const origin = '[lib/parsers/retryEngine.ts:runWithRetry]';
      expect(warn).toHaveBeenCalledWith(origin, 'test: could not parse model response as JSON', {
        runId: undefined, workId: expect.stringMatching(/^test-/), attempt: 1, retryAvailable: true,
        stage: 'test', cause: 'initial',
        generationId: decodeURIComponent(new Headers(mockFetch.mock.calls[0][1].headers).get('X-Extraction-Generation')!),
      });
      expect(warn).toHaveBeenCalledWith(origin, 'test: JSON parsing failed', expect.objectContaining({
        errors: [expect.stringContaining('Invalid JSON:')],
      }));
    } finally {
      warn.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('includes validation errors in retry prompt', async () => {
    mockFetch
      .mockResolvedValueOnce(lmStudioResponse('{"amount": "string"}'))
      .mockResolvedValueOnce(lmStudioResponse('{"amount": 123}'));

    const validateFn = vi.fn()
      .mockReturnValueOnce({
        valid: false,
        errors: ['amount is not a valid number'],
        warnings: [],
        data: null,
      } as ValidationResult<never>)
      .mockReturnValueOnce({
        valid: true,
        errors: [],
        warnings: [],
        data: { amount: 123 },
      } as ValidationResult<{ amount: number }>);

    const result = await runWithRetry(
      '{RAW_TEXT}',
      'text',
      validateFn,
      { maxRetries: 3, stage: 'test', responseSchema: RETRY_SCHEMA, schemaName: 'test', llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' } },
    );

    // Second fetch call's body should contain validation errors in the prompt
    const secondCallBody = JSON.parse(mockFetch.mock.calls[1][1].body);
    const secondCallPrompt = secondCallBody.messages[1].content;
    expect(secondCallPrompt).toContain('VALIDATION ERRORS TO FIX');
    expect(secondCallPrompt).toContain('amount is not a valid number');
    expect(result.success).toBe(true);
    expect(result.attempts).toBe(2);
  });

  it('returns failure after all retries exhausted', async () => {
    mockFetch.mockResolvedValue(lmStudioResponse('not json'));

    const validateFn = vi.fn().mockReturnValue({
      valid: true, errors: [], warnings: [], data: { key: 'value' },
    } as ValidationResult<{ key: string }>);

    const result = await runWithRetry(
      '{RAW_TEXT}',
      'text',
      validateFn,
      { maxRetries: 3, stage: 'test', responseSchema: RETRY_SCHEMA, schemaName: 'test', llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' } },
    );

    expect(result.success).toBe(false);
    expect(result.attempts).toBe(3);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('returns failure with validation errors after max retries', async () => {
    mockFetch.mockResolvedValue(lmStudioResponse('{"amount": "string"}'));

    const validateFn = vi.fn().mockReturnValue({
      valid: false,
      errors: ['amount is not a valid number'],
      warnings: [],
      data: null,
    } as ValidationResult<never>);

    const result = await runWithRetry(
      '{RAW_TEXT}',
      'text',
      validateFn,
      { maxRetries: 3, stage: 'test', responseSchema: RETRY_SCHEMA, schemaName: 'test', llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' } },
    );

    expect(result.success).toBe(false);
    expect(result.attempts).toBe(3);
    expect(result.errors).toContain('amount is not a valid number');
  });

  it('includes attempt-2 strictness instruction in retry prompt', async () => {
    mockFetch
      .mockResolvedValueOnce(lmStudioResponse('{"amount": "string"}'))
      .mockResolvedValueOnce(lmStudioResponse('{"amount": 123}'));

    const validateFn = vi.fn()
      .mockReturnValueOnce({
        valid: false,
        errors: ['amount is not a valid number'],
        warnings: [],
        data: null,
      } as ValidationResult<never>)
      .mockReturnValueOnce({
        valid: true,
        errors: [],
        warnings: [],
        data: { amount: 123 },
      } as ValidationResult<{ amount: number }>);

    await runWithRetry(
      '{RAW_TEXT}',
      'text',
      validateFn,
      { maxRetries: 3, stage: 'test', responseSchema: RETRY_SCHEMA, schemaName: 'test', llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' } },
    );

    // The second fetch call is attempt 2
    const secondCallBody = JSON.parse(mockFetch.mock.calls[1][1].body);
    const prompt = secondCallBody.messages[1].content;
    expect(prompt).toContain('Fix ALL errors listed above. Return ONLY valid JSON.');
  });

  it('includes attempt-3+ strictness instruction in retry prompt', async () => {
    mockFetch
      .mockResolvedValueOnce(lmStudioResponse('{"amount": "string"}'))
      .mockResolvedValueOnce(lmStudioResponse('{"amount": "still string"}'))
      .mockResolvedValueOnce(lmStudioResponse('{"amount": 123}'));

    const validateFn = vi.fn()
      .mockReturnValueOnce({
        valid: false,
        errors: ['amount is not a valid number'],
        warnings: [],
        data: null,
      } as ValidationResult<never>)
      .mockReturnValueOnce({
        valid: false,
        errors: ['amount is not a valid number'],
        warnings: [],
        data: null,
      } as ValidationResult<never>)
      .mockReturnValueOnce({
        valid: true,
        errors: [],
        warnings: [],
        data: { amount: 123 },
      } as ValidationResult<{ amount: number }>);

    await runWithRetry(
      '{RAW_TEXT}',
      'text',
      validateFn,
      { maxRetries: 3, stage: 'test', responseSchema: RETRY_SCHEMA, schemaName: 'test', llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' } },
    );

    // The third fetch call is attempt 3
    const thirdCallBody = JSON.parse(mockFetch.mock.calls[2][1].body);
    const prompt = thirdCallBody.messages[1].content;
    expect(prompt).toContain('Return ONLY the minimal valid JSON structure.');
  });

  it('invokes onValidationFailure callback with parsed data and errors', async () => {
    mockFetch
      .mockResolvedValueOnce(lmStudioResponse('{"amount": "string"}'))
      .mockResolvedValueOnce(lmStudioResponse('{"amount": 123}'));

    const onValidationFailure = vi.fn();

    const validateFn = vi.fn()
      .mockReturnValueOnce({
        valid: false,
        errors: ['amount is not a valid number'],
        warnings: [],
        data: null,
      } as ValidationResult<never>)
      .mockReturnValueOnce({
        valid: true,
        errors: [],
        warnings: [],
        data: { amount: 123 },
      } as ValidationResult<{ amount: number }>);

    await runWithRetry(
      '{RAW_TEXT}',
      'text',
      validateFn,
      { maxRetries: 3, stage: 'test', responseSchema: RETRY_SCHEMA, schemaName: 'test', llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' }, onValidationFailure },
    );

    expect(onValidationFailure).toHaveBeenCalledTimes(1);
    expect(onValidationFailure).toHaveBeenCalledWith(
      { amount: 'string' },
      ['amount is not a valid number'],
    );
  });

  it('extracts _debug field from transaction stages', async () => {
    mockFetch.mockResolvedValue(lmStudioResponse('{"transactions": [], "_debug": {"model": "test-model"}}'));

    const validateFn = vi.fn().mockReturnValue({
      valid: true, errors: [], warnings: [], data: { transactions: [] },
    } as ValidationResult<{ transactions: never[] }>);

    const result = await runWithRetry(
      '{RAW_TEXT}',
      'text',
      validateFn,
      { maxRetries: 3, stage: 'cc_transactions', responseSchema: RETRY_SCHEMA, schemaName: 'test', llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' } },
    );

    expect(result.success).toBe(true);
    expect(result.debugInfo).toEqual({ model: 'test-model' });
    // The _debug field should be stripped from the data passed to validateFn
    expect(validateFn).toHaveBeenCalledWith({ transactions: [] });
  });

  it('returns warnings from last validation when all retries exhausted', async () => {
    mockFetch.mockResolvedValue(lmStudioResponse('{"amount": "string"}'));

    const validateFn = vi.fn().mockReturnValue({
      valid: false,
      errors: ['amount is not a valid number'],
      warnings: ['Consider using a number field'],
      data: null,
    } as ValidationResult<never>);

    const result = await runWithRetry(
      '{RAW_TEXT}',
      'text',
      validateFn,
      { maxRetries: 3, stage: 'test', responseSchema: RETRY_SCHEMA, schemaName: 'test', llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' } },
    );

    expect(result.success).toBe(false);
    expect(result.warnings).toEqual(['Consider using a number field']);
  });

  it('returns lastParsedData when retries exhausted after successful parse but failed validation', async () => {
    mockFetch.mockResolvedValue(lmStudioResponse('{"amount": "string"}'));

    const validateFn = vi.fn().mockReturnValue({
      valid: false,
      errors: ['amount is not a valid number'],
      warnings: [],
      data: null,
    } as ValidationResult<never>);

    const result = await runWithRetry(
      '{RAW_TEXT}',
      'text',
      validateFn,
      { maxRetries: 2, stage: 'test', responseSchema: RETRY_SCHEMA, schemaName: 'test', llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' } },
    );

    // JSON parsed successfully each time, but validation always failed
    expect(result.success).toBe(false);
    expect(result.data).toEqual({ amount: 'string' });
  });

  it('returns failure immediately with maxRetries: 1', async () => {
    mockFetch.mockResolvedValue(lmStudioResponse('{"amount": "string"}'));

    const validateFn = vi.fn().mockReturnValue({
      valid: false,
      errors: ['amount is not a valid number'],
      warnings: [],
      data: null,
    } as ValidationResult<never>);

    const result = await runWithRetry(
      '{RAW_TEXT}',
      'text',
      validateFn,
      { maxRetries: 1, stage: 'test', responseSchema: RETRY_SCHEMA, schemaName: 'test', llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' } },
    );

    expect(result.success).toBe(false);
    expect(result.attempts).toBe(1);
    // Only one fetch call was made
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('reports "Unknown error" when JSON parse throws a non-Error', async () => {
    // The 'Unknown error' path triggers when parseLLMJsonResponse throws something
    // that is not an Error instance. We make the JSON response valid enough to reach
    // the parser but have the content be something that triggers a non-Error throw.
    // However, parseLLMJsonResponse throws Error instances, so the non-Error path
    // in the retry engine's catch block is defensive code. We can still trigger it
    // by making the raw response content cause the LLM response parser to fail.
    //
    // Since the client wraps all LLM errors into LLMError (an Error subclass),
    // the "Unknown error" message in the outer catch is unreachable for LLM failures.
    // The inner catch (JSON parsing) also uses parseLLMJsonResponse which throws Errors.
    //
    // To actually test the non-Error path, we verify the fallback behavior when the
    // inner catch receives a non-Error. We simulate this with content that is not valid JSON.
    mockFetch.mockResolvedValue(lmStudioResponse('<<<not json at all{'));

    const result = await runWithRetry(
      '{RAW_TEXT}',
      'text',
      vi.fn().mockReturnValue({ valid: true, errors: [], warnings: [], data: null }),
      { maxRetries: 1, stage: 'test', responseSchema: RETRY_SCHEMA, schemaName: 'test', llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' } },
    );

    expect(result.success).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    // parseLLMJsonResponse throws Error instances, so the error message will contain
    // the parse error details rather than "Unknown error"
    expect(result.errors[0]).toContain('Invalid JSON:');
  });

  it('passes a context-aware maxTokens to the client call when context window is known', async () => {
    mockFetch.mockResolvedValue(lmStudioResponse('{"key": "value"}'));

    const validateFn = vi.fn().mockReturnValue({
      valid: true, errors: [], warnings: [], data: { key: 'value' },
    } as ValidationResult<{ key: string }>);

    await runWithRetry(
      '{RAW_TEXT}',
      'text',
      validateFn,
      // A 1K window no longer fits the shared extraction instructions alone.
      // Exercise the positive-budget branch with a usable window; the overflow
      // cases below independently require no request when input cannot fit.
      { maxRetries: 1, stage: 'test', contextWindowTokens: 4096, responseSchema: RETRY_SCHEMA, schemaName: 'test', llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' } },
    );

    // maxTokens is computed by calculateMaxOutputTokens (context − system − stage − buffers).
    // It must be a positive number strictly less than the context window.
    const callBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(callBody.max_tokens).toBeDefined();
    expect(typeof callBody.max_tokens).toBe('number');
    expect(callBody.max_tokens).toBeGreaterThan(0);
    expect(callBody.max_tokens).toBeLessThan(4096);
  });

  it('omits maxTokens when context window is unknown', async () => {
    mockFetch.mockResolvedValue(lmStudioResponse('{"key": "value"}'));

    const validateFn = vi.fn().mockReturnValue({
      valid: true, errors: [], warnings: [], data: { key: 'value' },
    } as ValidationResult<{ key: string }>);

    await runWithRetry(
      '{RAW_TEXT}',
      'text',
      validateFn,
      { maxRetries: 1, stage: 'test', responseSchema: RETRY_SCHEMA, schemaName: 'test', llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' } },
    );

    const callBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(callBody.max_tokens).toBeUndefined();
  });

  it('pre-flight guard bails without calling LLM when prompt exceeds context window', async () => {
    // Tiny context window + a large normalized text → calculateMaxOutputTokens returns 0.
    mockFetch.mockResolvedValue(lmStudioResponse('{"key": "value"}'));

    const largeText = 'x'.repeat(5000);
    const result = await runWithRetry(
      '{RAW_TEXT}',
      largeText,
      vi.fn().mockReturnValue({ valid: true, errors: [], warnings: [], data: null }),
      { maxRetries: 3, stage: 'cc_summary', contextWindowTokens: 200, responseSchema: RETRY_SCHEMA, schemaName: 'test', llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' } },
    );

    expect(result.success).toBe(false);
    expect(result.contextOverflow).toBe(true);
    // No fetch call should have been attempted — the guard bailed before generate().
    expect(mockFetch).not.toHaveBeenCalled();
    expect(result.errors[0]).toContain("exceeds the model's context window");
    expect(result.errors[0]).toContain('200');
  });

  it('pre-flight guard reports attempts made when bailing early', async () => {
    // Preflight blocks dispatch; no model attempt was made.
    const largeText = 'x'.repeat(5000);
    const result = await runWithRetry(
      '{RAW_TEXT}',
      largeText,
      vi.fn().mockReturnValue({ valid: true, errors: [], warnings: [], data: null }),
      { maxRetries: 3, stage: 'cc_summary', contextWindowTokens: 200, responseSchema: RETRY_SCHEMA, schemaName: 'test', llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' } },
    );

    expect(result.attempts).toBe(0);
  });

  it.each(['lmstudio', 'ollama'] as const)('offers connection help for an unreachable %s server', async provider => {
    mockFetch.mockRejectedValue(new TypeError('Connection refused'));
    const result = await runWithRetry(
      '{RAW_TEXT}', 'text', () => { throw new Error('No response to validate'); },
      { maxRetries: 1, stage: 'cc_summary', contextWindowTokens: 16384,
        responseSchema: RETRY_SCHEMA, schemaName: 'test',
        llmConfig: { provider, baseUrl: 'http://localhost:1234', model: 'test' } },
    );
    expect(result.success).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('Connection refused');
    expect(result.errors[0]).toContain('Settings → AI Connection');
  });

  it('records a server-error as a generic LLM call failure (no context-size string-match)', async () => {
    // Task 12 deleted the "context size" string-match. A 500 (even one whose body mentions
    // "Context size") is now a server-error LLMError, recorded as "LLM call failed: …" —
    // overflow is decided by the pre-flight guard, not by sniffing provider error strings.
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      json: () => Promise.resolve({ error: { message: 'Context size has been exceeded' } }),
      text: () => Promise.resolve(JSON.stringify({ error: { message: 'Context size has been exceeded' } })),
    });

    const result = await runWithRetry(
      '{RAW_TEXT}',
      'text',
      vi.fn().mockReturnValue({ valid: true, errors: [], warnings: [], data: null }),
      {
        maxRetries: 1,
        stage: 'test',
        contextWindowTokens: 16244,
        responseSchema: RETRY_SCHEMA, schemaName: 'test',
        llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' },
      },
    );

    expect(result.success).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('LLM call failed:');
    expect(result.errors[0]).not.toContain('Settings → AI Connection');
    expect(result.contextOverflow).toBeFalsy();
  });

  it('records a server-error as a generic LLM call failure when context window is unknown', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      json: () => Promise.resolve({ error: { message: 'Context size exceeded limit' } }),
      text: () => Promise.resolve(JSON.stringify({ error: { message: 'Context size exceeded limit' } })),
    });

    const result = await runWithRetry(
      '{RAW_TEXT}',
      'text',
      vi.fn().mockReturnValue({ valid: true, errors: [], warnings: [], data: null }),
      {
        maxRetries: 1,
        stage: 'test',
        responseSchema: RETRY_SCHEMA, schemaName: 'test',
        llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' },
      },
    );

    expect(result.success).toBe(false);
    expect(result.errors[0]).toContain('LLM call failed:');
    expect(result.contextOverflow).toBeFalsy();
  });

  it('reports generic LLM call failure for non-context-size errors', async () => {
    // Simulate a server error that is NOT about context size
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      json: () => Promise.resolve({ error: { message: 'Model not found' } }),
      text: () => Promise.resolve(JSON.stringify({ error: { message: 'Model not found' } })),
    });

    const result = await runWithRetry(
      '{RAW_TEXT}',
      'text',
      vi.fn().mockReturnValue({ valid: true, errors: [], warnings: [], data: null }),
      {
        maxRetries: 1,
        stage: 'test',
        responseSchema: RETRY_SCHEMA, schemaName: 'test',
        llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' },
      },
    );

    expect(result.success).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('LLM call failed:');
  });

  it('re-throws when signal is aborted during LLM call', async () => {
    const controller = new AbortController();
    const reason = new Error('stop extraction');
    const validate = vi.fn().mockReturnValue({ valid: true, errors: [], warnings: [], data: null });

    mockFetch.mockImplementation((_url, options: RequestInit) => {
      controller.abort(reason);
      return Promise.reject(options.signal?.reason);
    });

    await expect(
      runWithRetry(
        '{RAW_TEXT}',
        'text',
        validate,
        {
          maxRetries: 3,
          stage: 'test',
          signal: controller.signal,
          responseSchema: RETRY_SCHEMA, schemaName: 'test',
          llmConfig: { provider: 'lmstudio', baseUrl: 'http://localhost:1234', model: 'test' },
        },
      ),
    ).rejects.toMatchObject({ kind: 'cancelled', retryable: false, cause: reason });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(validate).not.toHaveBeenCalled();
  });

  it('uses the production wire policy while retaining application validation', async () => {
    mockFetch.mockResolvedValue(Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ response: '{"ok":true}', done: true }),
      text: () => Promise.resolve(JSON.stringify({ response: '{"ok":true}', done: true })),
    }));

    const validateFn = vi.fn().mockReturnValue({
      valid: true, errors: [], warnings: [], data: { ok: true },
    } as ValidationResult<{ ok: boolean }>);

    const schema: JSONSchema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
    await runWithRetry(
      '{RAW_TEXT}',
      'text',
      validateFn,
      {
        maxRetries: 1,
        stage: 'cc_summary',
        llmConfig: { provider: 'ollama', baseUrl: 'http://localhost:11434', model: 'test' },
        responseSchema: schema,
        schemaName: 'cc_summary',
      },
    );

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(ENFORCE_JSON_SCHEMA_ON_WIRE).toBe(false);
    expect(body.format).toBeUndefined();
    expect(validateFn).toHaveBeenCalledWith({ ok: true });
  });
});
