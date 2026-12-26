import { categorizeTransactions } from '@/lib/categorization/aiCategorizer';
import { SourceType } from '@/models/SourceType';
import { makeTransaction } from '../factories';
import { setTestContext, withModelDiscovery } from '../helpers/modelTransport';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@/lib/llm/client';
import type { LLMProvider } from '@/lib/llm/types';

const fetchBoundary = vi.fn<typeof fetch>();
const runtime = (provider: LLMProvider) => ({
  provider, baseUrl: provider === 'ollama' ? 'http://localhost:11434' : 'http://localhost:1234',
});
const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const validReply = (provider: LLMProvider) => reply(provider === 'ollama'
  ? { response: 'answer' } : { choices: [{ message: { content: 'answer' } }] });

beforeEach(() => vi.stubGlobal('fetch', fetchBoundary));
afterEach(() => { vi.unstubAllGlobals(); fetchBoundary.mockReset(); });

describe('successful HTTP responses with invalid provider data', () => {
  it.each(['lmstudio', 'ollama'] as const)('rejects a numeric model answer from %s after one dispatch', async provider => {
    fetchBoundary.mockResolvedValue(reply(provider === 'ollama'
      ? { response: 42 } : { choices: [{ message: { content: 42 } }] }));
    const { baseUrl } = runtime(provider);
    await expect(createClient(provider).generate(baseUrl, 'model', 'prompt', { responseFormat: 'text' }))
      .rejects.toMatchObject({ kind: 'invalid-response', retryable: false });
    expect(fetchBoundary).toHaveBeenCalledTimes(1);
  });

  it.each(['lmstudio', 'ollama'] as const)('rejects a missing model answer from %s after one dispatch', async provider => {
    fetchBoundary.mockResolvedValue(reply(provider === 'ollama' ? {} : { choices: [] }));
    const { baseUrl } = runtime(provider);
    await expect(createClient(provider).generate(baseUrl, 'model', 'prompt', { responseFormat: 'text' }))
      .rejects.toMatchObject({ kind: 'invalid-response', retryable: false });
    expect(fetchBoundary).toHaveBeenCalledTimes(1);
  });

  it.each(['lmstudio', 'ollama'] as const)('rejects a null response envelope from %s after one dispatch', async provider => {
    fetchBoundary.mockResolvedValue(reply(null));
    const { baseUrl } = runtime(provider);
    await expect(createClient(provider).generate(baseUrl, 'model', 'prompt', { responseFormat: 'text' }))
      .rejects.toMatchObject({ kind: 'invalid-response', retryable: false });
    expect(fetchBoundary).toHaveBeenCalledTimes(1);
  });

  it.each(['lmstudio', 'ollama'] as const)('rejects invalid token usage from %s after one dispatch', async provider => {
    fetchBoundary.mockResolvedValue(reply(provider === 'ollama'
      ? { response: 'answer', prompt_eval_count: 'many' }
      : { choices: [{ message: { content: 'answer' } }], usage: { prompt_tokens: 'many' } }));
    const { baseUrl } = runtime(provider);
    await expect(createClient(provider).generate(baseUrl, 'model', 'prompt', { responseFormat: 'text' }))
      .rejects.toMatchObject({ kind: 'invalid-response', retryable: false });
    expect(fetchBoundary).toHaveBeenCalledTimes(1);
  });

  it.each(['lmstudio', 'ollama'] as const)('rejects malformed JSON from %s after one dispatch', async provider => {
    fetchBoundary.mockResolvedValue(new Response('{', { status: 200 }));
    const { baseUrl } = runtime(provider);
    await expect(createClient(provider).generate(baseUrl, 'model', 'prompt', { responseFormat: 'text' }))
      .rejects.toMatchObject({ kind: 'invalid-response', retryable: false });
    expect(fetchBoundary).toHaveBeenCalledTimes(1);
  });

  it.each(['lmstudio', 'ollama'] as const)('accepts a valid %s reply', async provider => {
    fetchBoundary.mockResolvedValue(validReply(provider));
    const { baseUrl } = runtime(provider);
    await expect(createClient(provider).generate(baseUrl, 'model', 'prompt', { responseFormat: 'text' }))
      .resolves.toBe('answer');
    expect(fetchBoundary).toHaveBeenCalledTimes(1);
  });

  it.each(['lmstudio', 'ollama'] as const)('still retries a fetch failure for %s', async provider => {
    fetchBoundary.mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(validReply(provider));
    const { baseUrl } = runtime(provider);
    await expect(createClient(provider).generate(baseUrl, 'model', 'prompt', { responseFormat: 'text' }))
      .resolves.toBe('answer');
    expect(fetchBoundary).toHaveBeenCalledTimes(2);
  });
});

describe('provider completion signals during classification', () => {
  // The content looks complete. Only the provider tells us it was interrupted.
  const text = JSON.stringify({
    cafe: { classificationStatus: 'resolved', transactionSubType: 'purchase', category: 'dining', confidence: 0.95 },
  });
  it.each([
    { provider: 'lmstudio', body: { choices: [{ message: { content: text }, finish_reason: 'content_filter' }] } },
    { provider: 'lmstudio', body: { choices: [{ message: { content: text }, finish_reason: 'tool_calls' }] } },
    { provider: 'ollama', body: { response: text, done: false } },
    { provider: 'ollama', body: { response: text, done: true, done_reason: 'cancelled' } },
  ] as const)('refuses an interrupted $provider classification after one call', async ({ provider, body }) => {
    fetchBoundary.mockResolvedValue(reply(body));
    await expect(createClient(provider).generate(runtime(provider).baseUrl, 'model', 'Classify', {
      responseFormat: 'text', schemaName: 'categorization', stage: 'categorize',
    })).rejects.toMatchObject({ kind: 'invalid-response', retryable: false });
    expect(fetchBoundary).toHaveBeenCalledTimes(1);

    // The caller must keep the row available for review without trusting the partial answer.
    setTestContext({ provider, contextLength: 16384, modelId: 'model' });
    fetchBoundary.mockReset().mockResolvedValue(reply(body));
    vi.stubGlobal('fetch', withModelDiscovery(fetchBoundary));
    const [row] = await categorizeTransactions([
      makeTransaction({ id: 'cafe', type: 'debit', description: 'Corner cafe', sourceType: SourceType.Bank }),
    ], { ...runtime(provider), model: 'model' });
    expect(fetchBoundary).toHaveBeenCalledTimes(1);
    expect(row).toMatchObject({ source: 'keyword', classificationIssue: { kind: 'failed' } });
  });
});

describe.each(['lmstudio', 'ollama'] as const)('%s generation contract', provider => {
  const client = createClient(provider);
  const { baseUrl } = runtime(provider);
  it.each(['chat-query-plan', 'cc_transactions', 'insights'])('rejects explicitly interrupted %s JSON', async stage => {
    const text = '{"transactions":[]}';
    for (const fields of provider === 'ollama'
      ? [{ done: false }, { done: true, done_reason: 'cancelled' }, { done: 'false' }, { done: false, done_reason: 'stop' }]
      : [{ finish_reason: 'content_filter' }, { finish_reason: 'tool_calls' }, { finish_reason: 0 }]) {
      fetchBoundary.mockReset().mockResolvedValueOnce(reply(provider === 'ollama' ? { response: text, ...fields }
        : { choices: [{ message: { content: text }, ...fields }] }));
      await expect(client.generateWithUsage(baseUrl, 'model', 'prompt', { responseFormat: 'text', stage }))
        .rejects.toMatchObject({ kind: 'invalid-response', retryable: false });
      expect(fetchBoundary).toHaveBeenCalledOnce();
    }
  });

  it('identifies both attempts of one import without changing the prompt', async () => {
    fetchBoundary.mockResolvedValueOnce(new Response('busy', { status: 503 })).mockResolvedValueOnce(validReply(provider));
    await expect(client.generate(baseUrl, 'model', 'prompt', { responseFormat: 'text',
      diagnostics: { stage: 'cc_transactions', runId: 'run-marker', workId: 'w', generationId: 'w:1',
        attempt: 1, cause: 'initial', sourceStartLine: 5, sourceEndLine: 10 } })).resolves.toBe('answer');
    expect(fetchBoundary).toHaveBeenCalledTimes(2);
    fetchBoundary.mock.calls.forEach(([, init], i) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('X-Import-Run')).toBe('run-marker');
      expect(headers.get('X-Request-Id')).toBe(encodeURIComponent('w:1:http-' + (i + 1)));
      expect(headers.get('X-Transport-Attempt')).toBe(String(i + 1));
      expect(headers.get('X-Source-End-Line')).toBe('10');
      expect(init?.body).not.toContain('run-marker');
    });
  });
});
