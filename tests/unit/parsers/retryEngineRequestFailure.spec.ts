import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runWithRetry, type RetryConfig, type ValidationResult } from '@/lib/parsers/retryEngine';
import { ENFORCE_JSON_SCHEMA_ON_WIRE } from '@/lib/llm/types';
import { EXTRACTION_SYSTEM_PROMPT } from '@/lib/llm/prompts';
import { buildTransactionsPrompt } from '@/lib/parsers/extractTransactions';
import { validateTransactions } from '@/lib/verification/validationEngine';
import { identifyStatementDateOrder } from '@/lib/parsers/dateParser';

const mockFetch = vi.fn();
const config: RetryConfig = {
  maxRetries: 3,
  stage: 'cc_transactions',
  contextWindowTokens: 16384,
  responseSchema: { type: 'object', properties: { transactions: { type: 'array' } } },
  schemaName: 'transactions',
  llmConfig: { provider: 'lmstudio' as const, baseUrl: 'http://localhost:1234', model: 'test' },
};
const validate = () => ({ valid: true, errors: [], warnings: [], data: { transactions: [] } });

function rejectedResponse(status: number, message: string) {
  return new Response(JSON.stringify({ error: { message } }), {
    status, headers: { 'Content-Type': 'application/json' },
  });
}

function modelResponse(content: string) {
  return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  });
}

describe('extraction request failures through the real client and adapter', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    vi.stubGlobal('fetch', mockFetch);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it.each(['bank', 'credit_card'] as const)(
    '%s retries a malformed model date with the shared system instruction and original source', async source => {
      const row = { date: '2025-15-07', description: 'Example merchant', amount: 117.3, type: 'credit' };
      const corrected = { ...row, date: '2025-07-15' };
      mockFetch.mockImplementationOnce(() => modelResponse(JSON.stringify({ transactions: [row] })))
        .mockImplementationOnce(() => modelResponse(JSON.stringify({ transactions: [corrected] })));
      const rawText = '1||Date||Description||Amount\n2||15/07/2025||Example merchant||117.30 Cr';
      const prompt = buildTransactionsPrompt(rawText, source, null, identifyStatementDateOrder(rawText));
      const result = await runWithRetry(prompt, rawText, validateTransactions, {
        ...config, stage: source === 'bank' ? 'bank_transactions' : 'cc_transactions',
      });

      expect(result.success).toBe(true);
      expect(result.attempts).toBe(2);
      expect(result.data?.transactions).toEqual([corrected]);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      const headers = mockFetch.mock.calls.map(call => new Headers(call[1].headers));
      expect(headers[0].get('X-Extraction-Attempt')).toBe('1');
      expect(headers[1].get('X-Extraction-Attempt')).toBe('2');
      expect(headers[1].get('X-Extraction-Work')).toBe(headers[0].get('X-Extraction-Work'));
      expect(headers[1].get('X-Extraction-Cause')).toBe('validation-retry');
      expect(headers[0].get('X-Request-Id')).not.toBe(headers[1].get('X-Request-Id'));
      const requests = mockFetch.mock.calls.map(call => JSON.parse(call[1].body));
      for (const request of requests) {
        expect(request.messages[0]).toEqual({ role: 'system', content: EXTRACTION_SYSTEM_PROMPT });
        expect(request.messages[1].content).toContain(rawText);
        expect(request.messages[1].content).toContain('Numeric source dates establish day/month/year');
        expect(request.messages[1].content).toContain('"15/07/2025" means 2025-07-15');
      }
      expect(requests[1].messages[1].content).toContain('Transaction[0]: date "2025-15-07" is invalid');
      expect(requests[1].messages[1].content).toContain('Required extraction output is YYYY-MM-DD');
      expect(requests[1].messages[1].content).toContain('statement-wide date-order guidance in this request');
      expect(requests[1].messages[1].content).toContain('Do not guess or blindly swap date components');
      expect(row.date).toBe('2025-15-07');
    },
  );

  it('stops at the existing retry limit when the model keeps returning an invalid date', async () => {
    mockFetch.mockImplementation(() => modelResponse(JSON.stringify({ transactions: [{
      date: '2025-15-07', description: 'Example merchant', amount: 117.3, type: 'debit',
    }] })));
    const result = await runWithRetry('Read {RAW_TEXT}', '15/07/2025 Example merchant 117.30', validateTransactions, config);
    expect(result.success).toBe(false);
    expect(result.attempts).toBe(config.maxRetries);
    expect(mockFetch).toHaveBeenCalledTimes(config.maxRetries);
    // Failed retries retain the last raw response for diagnostics, not accepted transactions.
    expect(result.data?.transactions).toEqual([{
      date: '2025-15-07', description: 'Example merchant', amount: 117.3, type: 'debit',
    }]);
    expect(validateTransactions(result.data).valid).toBe(false);
    expect(result.errors[0]).toContain('date "2025-15-07" is invalid');
  });

  it('preserves a rejected request error instead of replacing it with a null-output crash', async () => {
    mockFetch.mockImplementation(() => rejectedResponse(400, 'Context size has been exceeded.'));
    const validator = vi.fn(validate);
    const result = await runWithRetry('Read {RAW_TEXT}', 'source rows', validator, config);

    expect(result.success).toBe(false);
    expect(result.attempts).toBe(1);
    expect(result.data).toBeNull();
    expect(result.errors).toEqual(['LLM call failed: LM Studio error: Context size has been exceeded.']);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(validator).not.toHaveBeenCalled();
    expect(ENFORCE_JSON_SCHEMA_ON_WIRE).toBe(false);
    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).not.toHaveProperty('response_format');
  });

  it('does not restart transport retries after the client exhausts them', async () => {
    mockFetch.mockImplementation(() => rejectedResponse(500, 'Engine unavailable'));
    const result = await runWithRetry('Read {RAW_TEXT}', 'source rows', validate, config);

    expect(result.success).toBe(false);
    expect(result.attempts).toBe(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(result.errors).toEqual(['LLM call failed: LM Studio error: Engine unavailable']);
  });

  it('still recovers from a transient request failure through client-owned retries', async () => {
    mockFetch
      .mockImplementationOnce(() => rejectedResponse(500, 'Engine unavailable'))
      .mockImplementationOnce(() => modelResponse('{"transactions":[]}'));
    const result = await runWithRetry('Read source rows', 'source rows', validate, config);

    expect(result.success).toBe(true);
    expect(result.attempts).toBe(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const prompts = mockFetch.mock.calls.map((call) => JSON.parse(call[1].body).messages[1].content);
    expect(prompts).toEqual(['Read source rows', 'Read source rows']);
    const headers = mockFetch.mock.calls.map(call => new Headers(call[1].headers));
    expect(headers[0].get('X-Extraction-Generation')).toBe(headers[1].get('X-Extraction-Generation'));
    expect(headers.map(h => h.get('X-Transport-Attempt'))).toEqual(['1', '2']);
    expect(headers.map(h => h.get('X-Extraction-Attempt'))).toEqual(['1', '1']);
  });

  it('keeps the source text intact in validation retries, including literal replacement tokens', async () => {
    mockFetch
      .mockImplementationOnce(() => modelResponse('{"transactions":[]}'))
      .mockImplementationOnce(() => modelResponse('{"transactions":[]}'));
    const validator = vi.fn<() => ValidationResult<{ transactions: never[] }>>()
      .mockReturnValueOnce({ valid: false, errors: ['Missing rows'], warnings: [], data: null })
      .mockReturnValueOnce(validate());
    const source = 'merchant $& source rows';
    const result = await runWithRetry(`Read ${source}`, source, validator, config);

    expect(result.success).toBe(true);
    const first = JSON.parse(mockFetch.mock.calls[0][1].body).messages[1].content;
    const second = JSON.parse(mockFetch.mock.calls[1][1].body).messages[1].content;
    expect(first).toBe(`Read ${source}`);
    expect(second).toContain(`Read ${source}`);
    expect(second).toContain('Missing rows');
    expect(second).not.toContain('{RAW_TEXT}');
  });

  it('preserves a request error occurring after validation failed, without further extraction calls', async () => {
    mockFetch
      .mockImplementationOnce(() => modelResponse('{"transactions":[]}'))
      .mockImplementation(() => rejectedResponse(400, 'Request rejected'));
    const validator = vi.fn(() => ({ valid: false, errors: ['Missing rows'], warnings: [], data: null }));
    const result = await runWithRetry('Read {RAW_TEXT}', 'source rows', validator, config);

    expect(result.success).toBe(false);
    expect(result.attempts).toBe(2);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(result.errors).toEqual(['LLM call failed: LM Studio error: Request rejected']);
  });
});
