import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { LLMError, ENFORCE_JSON_SCHEMA_ON_WIRE } from '@/lib/llm/types';
import type { JSONSchema } from '@/lib/llm/types';

// Mock fetch — the only external boundary (LLM HTTP calls go through here)
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

import { createClient } from '@/lib/llm/client';
import { getBudgetContext } from '@/lib/llm/contextWindow';
import { useSettingsStore } from '@/lib/store/settingsStore';

describe('ordinary request usage measurement', () => {
  it('learns full input through the real adapter without a probe or accepting unvalidated output cost', async () => {
    useSettingsStore.setState({ tokenBudgetProfiles: {} });
    mockFetch.mockResolvedValueOnce(openaiGenerateResponse('{"transactions":[]}', { prompt_tokens: 1000, completion_tokens: 20 }));
    const runtime = { provider: 'lmstudio' as const, baseUrl: 'http://localhost:1234', model: 'ordinary-usage' };
    await createClient(runtime.provider).generateWithUsage(runtime.baseUrl, runtime.model, 'x'.repeat(2000), {
      stage: 'cc_transactions', systemPrompt: 's'.repeat(1000), responseFormat: 'json',
      schemaName: 'usage-test',
      responseSchema: { type: 'object', properties: { transactions: { type: 'array', items: { type: 'object' } } } },
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(getBudgetContext(runtime, 'cc_transactions').profile).toMatchObject({ inputs: [{ characters: 3000, tokens: 1000 }], outputs: [] });
    expect(getBudgetContext({ ...runtime, model: 'other-model' }, 'cc_transactions').profile).toBeUndefined();
    expect(getBudgetContext(runtime, 'bank_transactions').profile).toBeUndefined();
  });
});

it('preserves a provider output limit even when generation stopped before returning text', async () => {
  mockFetch.mockResolvedValueOnce(Response.json({ response: '', done: true, done_reason: 'length' }));
  await expect(createClient('ollama').generateWithUsage('http://localhost:11434', 'qwen3:4b',
    'Summarize', { responseFormat: 'text' })).rejects.toMatchObject({
    name: 'OutputLimitError', retryable: false,
  });
  expect(mockFetch).toHaveBeenCalledTimes(1);
});

describe('public streamed finish-reason propagation', () => {
  it.each(['lmstudio', 'ollama'] as const)('preserves the terminal length reason through %s', async provider => {
    const wire = provider === 'lmstudio' ? 'data:{"choices":[{"delta":{"content":"cut"},"finish_reason":"length"}]}\n\ndata:[DONE]'
      : '{"message":{"content":"cut"},"done":true,"done_reason":"length"}';
    mockFetch.mockResolvedValueOnce(new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(wire)); c.close(); } })));
    const chunks = [];
    for await (const chunk of createClient(provider).chatStream('http://localhost:1234', 'test-model', [], { responseFormat: 'text' })) chunks.push(chunk);
    expect(chunks.at(-1)?.finishReason).toBe('length'); expect(chunks.map(c => c.delta).join('')).toBe('cut');
  });
});

// ── Ollama response helpers ──────────────────────────────────────────────────

function ollamaGenerateResponse(text: string, usage?: { prompt_eval_count: number; eval_count: number }) {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve({
      response: text,
      ...(usage ?? {}),
    }),
    text: () => Promise.resolve(JSON.stringify({ response: text })),
  };
}

function ollamaErrorStatus(status: number, message: string) {
  return {
    ok: false,
    status,
    statusText: message,
    text: () => Promise.resolve(message),
    json: () => Promise.resolve({ error: message }),
  };
}

// ── OpenAI (LM Studio) response helpers ──────────────────────────────────────

function openaiGenerateResponse(text: string, usage?: { prompt_tokens: number; completion_tokens: number }) {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve({
      choices: [{ message: { content: text } }],
      usage: usage ?? undefined,
    }),
    text: () => Promise.resolve(JSON.stringify({
      choices: [{ message: { content: text } }],
      usage,
    })),
  };
}

// ── Setup ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  mockFetch.mockReset();
  useSettingsStore.setState({ tokenBudgetProfiles: {} });
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── generate ──────────────────────────────────────────────────────────────────

describe('createClient.generate', () => {
  const client = createClient('ollama');

  it('forwards systemPrompt separately — does not concatenate it into the prompt', async () => {
    mockFetch.mockResolvedValue(ollamaGenerateResponse('response'));

    await client.generate('http://localhost:11434', 'llama3', 'user prompt', {
      responseFormat: 'text',
      systemPrompt: 'SYS',
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.prompt).toBe('user prompt'); // bare user prompt — no concat
    expect(body.system).toBe('SYS');          // system prompt delivered as a system message
  });

  it('preserves the context window while the production policy omits schema on the wire', async () => {
    mockFetch.mockResolvedValue(ollamaGenerateResponse('response'));
    const schema: JSONSchema = { type: 'object', properties: { x: { type: 'number' } }, required: ['x'] };

    await client.generate('http://localhost:11434', 'llama3', 'prompt', {
      responseFormat: 'json',
      responseSchema: schema,
      schemaName: 'thing',
      contextWindow: 32768,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(ENFORCE_JSON_SCHEMA_ON_WIRE).toBe(false);
    expect(body).not.toHaveProperty('format');
    expect(body.options.num_ctx).toBe(32768);
  });

  it('defaults temperature to 0', async () => {
    mockFetch.mockResolvedValue(ollamaGenerateResponse('response'));

    await client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text' });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.options.temperature).toBe(0);
  });

  it('passes caller temperature override', async () => {
    mockFetch.mockResolvedValue(ollamaGenerateResponse('response'));

    await client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text', temperature: 0.5 });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.options.temperature).toBe(0.5);
  });

  it('does not set maxTokens by default', async () => {
    mockFetch.mockResolvedValue(ollamaGenerateResponse('response'));

    await client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text' });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.options.num_predict).toBeUndefined();
  });

  it('passes maxOutputTokens from options', async () => {
    mockFetch.mockResolvedValue(ollamaGenerateResponse('response'));

    await client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text', maxOutputTokens: 8192 });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.options.num_predict).toBe(8192);
  });

  it('passes contextWindow to adapter options (num_ctx)', async () => {
    mockFetch.mockResolvedValue(ollamaGenerateResponse('response'));

    await client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text', contextWindow: 32768 });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.options.num_ctx).toBe(32768);
  });

  it('routes to ollama adapter for ollama provider', async () => {
    mockFetch.mockResolvedValue(ollamaGenerateResponse('response'));

    await client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text' });

    expect(mockFetch.mock.calls[0][0]).toBe('http://localhost:11434/api/generate');
  });

  it('routes to openai adapter for lmstudio provider', async () => {
    const lmClient = createClient('lmstudio');
    mockFetch.mockResolvedValue(openaiGenerateResponse('response'));

    await lmClient.generate('http://localhost:1234', 'mistral', 'prompt', { responseFormat: 'text' });

    expect(mockFetch.mock.calls[0][0]).toBe('http://localhost:1234/v1/chat/completions');
  });

  it('trims the response', async () => {
    mockFetch.mockResolvedValue(ollamaGenerateResponse('  response text  '));

    const result = await client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text' });

    expect(result).toBe('response text');
  });

  it('throws LLMError on empty response', async () => {
    mockFetch.mockResolvedValue(ollamaGenerateResponse(''));

    try {
      await client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text' });
      expect.fail('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(LLMError);
      expect((e as LLMError).retryable).toBe(false);
      expect((e as LLMError).message).toContain('empty response');
    }
  });

  it('throws LLMError on whitespace-only response', async () => {
    mockFetch.mockResolvedValue(ollamaGenerateResponse('   '));

    await expect(client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text' })).rejects.toThrow('empty response');
  });

  it('retries once on retryable error (500)', async () => {
    mockFetch
      .mockResolvedValueOnce(ollamaErrorStatus(500, 'internal error'))
      .mockResolvedValueOnce(ollamaGenerateResponse('recovered'));

    const result = await client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text' });

    expect(result).toBe('recovered');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('does not retry on non-retryable error (404)', async () => {
    mockFetch.mockResolvedValue(ollamaErrorStatus(404, 'model not found'));

    await expect(client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text' })).rejects.toThrow();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('honors a single-attempt request even on a retryable server error', async () => {
    mockFetch.mockResolvedValueOnce(ollamaErrorStatus(500, 'internal error'));
    await expect(client.generate('http://localhost:11434', 'llama3', 'prompt', {
      responseFormat: 'text', maxAttempts: 1,
    })).rejects.toThrow();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('does not retry when external signal is aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    // A pre-cancelled request must not reach the adapter/fetch boundary.

    await expect(
      client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text', signal: controller.signal }),
    ).rejects.toThrow();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('classifies network TypeError as retryable', async () => {
    mockFetch
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(ollamaGenerateResponse('recovered'));

    const result = await client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text' });
    expect(result).toBe('recovered');
  });

  it('classifies 500 status as retryable', async () => {
    mockFetch
      .mockResolvedValueOnce(ollamaErrorStatus(500, 'server error'))
      .mockResolvedValueOnce(ollamaGenerateResponse('recovered'));

    const result = await client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text' });
    expect(result).toBe('recovered');
  });

  it('classifies 404 status as non-retryable', async () => {
    mockFetch.mockResolvedValue(ollamaErrorStatus(404, 'model not found'));

    try {
      await client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text' });
      expect.fail('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(LLMError);
      expect((e as LLMError).retryable).toBe(false);
    }
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('returns trimmed text with usage telemetry', async () => {
    mockFetch.mockResolvedValue(ollamaGenerateResponse('response text', {
      prompt_eval_count: 100,
      eval_count: 50,
    }));

    const result = await client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text', stage: 'transactions' });

    expect(result).toBe('response text');
  });

  it('works without usage data', async () => {
    mockFetch.mockResolvedValue(ollamaGenerateResponse('response'));

    const result = await client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text' });

    expect(result).toBe('response');
  });
});

// ── chatStream ────────────────────────────────────────────────────────────────

describe('createClient.chatStream', () => {
  const client = createClient('ollama');

  it('defaults temperature to 0.7', async () => {
    // Simulate Ollama streaming response: NDJSON with a single chunk
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(JSON.stringify({ message: { content: 'hi' }, done: true }) + '\n'));
        controller.close();
      },
    });

    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      body: stream,
    });

    for await (const chunk of client.chatStream('http://localhost:11434', 'llama3', [], { responseFormat: 'text' })) { void chunk; break; }

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.options.temperature).toBe(0.7);
  });

  it('passes caller temperature override', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(JSON.stringify({ message: { content: '' }, done: true }) + '\n'));
        controller.close();
      },
    });

    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      body: stream,
    });

    for await (const chunk of client.chatStream('http://localhost:11434', 'llama3', [], { responseFormat: 'text', temperature: 0.05 })) { void chunk; break; }

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.options.temperature).toBe(0.05);
  });

  it('yields chunks from the adapter', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(JSON.stringify({ message: { content: 'Hello' }, done: false }) + '\n'));
        controller.enqueue(encoder.encode(JSON.stringify({ message: { content: ' world' }, done: true }) + '\n'));
        controller.close();
      },
    });

    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      body: stream,
    });

    const chunks: string[] = [];
    for await (const chunk of client.chatStream('http://localhost:11434', 'llama3', [], { responseFormat: 'text' })) {
      chunks.push(chunk.delta);
    }

    expect(chunks).toEqual(['Hello', ' world']);
  });

  it('passes extra options to adapter', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(JSON.stringify({ message: { content: '' }, done: true }) + '\n'));
        controller.close();
      },
    });

    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      body: stream,
    });

    for await (const chunk of client.chatStream('http://localhost:11434', 'llama3', [], {
      responseFormat: 'text',
      contextWindow: 16384,
    })) { void chunk; break; }

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.options.num_ctx).toBe(16384);
  });

  it('does not prepend system prompt to messages', async () => {
    const messages = [{ role: 'user', content: 'hello' }];
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(JSON.stringify({ message: { content: '' }, done: true }) + '\n'));
        controller.close();
      },
    });

    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      body: stream,
    });

    for await (const chunk of client.chatStream('http://localhost:11434', 'llama3', messages, { responseFormat: 'text' })) { void chunk; break; }

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.messages).toEqual([{ role: 'user', content: 'hello' }]);
    expect(body.messages).toHaveLength(1);
  });
});

// ── listModels / checkStatus ──────────────────────────────────────────────────

describe('createClient.listModels', () => {
  const client = createClient('ollama');

  it('delegates to adapter and returns models (selected model enriched on demand)', async () => {
    // listModels: /api/tags, then /api/show for the SELECTED model only (spec §8).
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ models: [{ name: 'llama3' }] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ parameters: 'num_ctx 8192', model_info: {} }),
      });

    const models = await client.listModels('http://localhost:11434', 'llama3');

    expect(models).toEqual([{ id: 'llama3', contextLength: 8192 }]);
  });

  it('returns models without enrichment when no selected model is given', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ models: [{ name: 'llama3' }] }),
    });

    const models = await client.listModels('http://localhost:11434');

    expect(models).toEqual([{ id: 'llama3' }]);
    expect(mockFetch).toHaveBeenCalledTimes(1); // /api/tags only — no /api/show
  });

  it('returns empty array on adapter error', async () => {
    mockFetch.mockRejectedValue(new Error('connection refused'));

    const models = await client.listModels('http://localhost:11434');

    expect(models).toEqual([]);
  });
});

describe('createClient.checkStatus', () => {
  const client = createClient('ollama');

  it('delegates to adapter and returns connected status', async () => {
    // checkStatus hits /api/tags for connectivity, then listModels hits /api/tags again.
    const tags = { ok: true, status: 200, json: () => Promise.resolve({ models: [{ name: 'llama3' }] }) };
    mockFetch.mockResolvedValueOnce(tags).mockResolvedValueOnce(tags);

    const result = await client.checkStatus('http://localhost:11434');

    expect(result.connected).toBe(true);
    expect(result.selectedModel).toBe('llama3');
  });

  it('returns disconnected on adapter error', async () => {
    mockFetch.mockRejectedValueOnce(new Error('unreachable'));

    const result = await client.checkStatus('http://localhost:11434');

    expect(result.connected).toBe(false);
    expect(result.models).toEqual([]);
  });
});

// ── Adversarial / edge case tests ────────────────────────────────────────────

describe('createClient edge cases', () => {
  const client = createClient('ollama');

  it('classifyError handles non-Error throws (string)', async () => {
    mockFetch.mockRejectedValueOnce('string error');

    try {
      await client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text' });
      expect.fail('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(LLMError);
      expect((e as LLMError).retryable).toBe(false);
    }
  });

  it('classifyError handles null throws', async () => {
    mockFetch.mockRejectedValueOnce(null);

    await expect(
      client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text' }),
    ).rejects.toThrow(LLMError);
  });

  it('retry does not fire when signal is already aborted before call', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text', signal: controller.signal }),
    ).rejects.toThrow();

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('classifyError handles 4xx (not 404) as non-retryable', async () => {
    mockFetch.mockResolvedValue(ollamaErrorStatus(400, 'bad request'));

    try {
      await client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text' });
      expect.fail('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(LLMError);
      expect((e as LLMError).retryable).toBe(false);
    }
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('classifyError handles 429 as non-retryable', async () => {
    mockFetch.mockResolvedValue(ollamaErrorStatus(429, 'rate limited'));

    try {
      await client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text' });
      expect.fail('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(LLMError);
      expect((e as LLMError).retryable).toBe(false);
    }
  });

  it('classifyError passes through existing LLMError without wrapping', async () => {
    // To get an LLMError through the adapter, we need the adapter to produce
    // a response that results in an empty string (which the client wraps in LLMError)
    // Then on retry, throw the LLMError. We'll use a different approach:
    // Force the adapter to throw a network error that the client wraps as retryable,
    // then on second attempt, produce an empty response (non-retryable LLMError).
    // Actually, we need to test that classifyError(identity) passes through LLMError.
    // The simplest way: first call throws TypeError (retryable), second call returns
    // empty string (produces LLMError with retryable=false).
    mockFetch
      .mockRejectedValueOnce(new TypeError('temporary'))
      .mockResolvedValueOnce(ollamaGenerateResponse(''));

    try {
      await client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text' });
      expect.fail('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(LLMError);
      expect((e as LLMError).retryable).toBe(false);
      expect((e as LLMError).message).toContain('empty response');
    }
  });

  it('classifyError passes LLMError through on first attempt without retrying', async () => {
    // Empty response on first attempt produces a non-retryable LLMError.
    // classifyError should return it unchanged (line 47: if (e instanceof LLMError) return e).
    // No retry should occur since the error is non-retryable.
    mockFetch.mockResolvedValueOnce(ollamaGenerateResponse(''));

    try {
      await client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text' });
      expect.fail('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(LLMError);
      expect((e as LLMError).retryable).toBe(false);
    }
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('second retry failure throws the last error', async () => {
    mockFetch
      .mockRejectedValueOnce(new TypeError('connection refused'))
      .mockRejectedValueOnce(new TypeError('connection refused again'));

    await expect(client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text' })).rejects.toThrow('connection refused again');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('chatStream wraps adapter errors in LLMError', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      text: () => Promise.resolve('Internal Server Error'),
    });

    await expect(async () => {
      for await (const chunk of client.chatStream('http://localhost:11434', 'llama3', [], { responseFormat: 'text' })) { void chunk; }
    }).rejects.toThrow(LLMError);
  });

  it('generate creates an AbortSignal for timeout', async () => {
    mockFetch.mockResolvedValue(ollamaGenerateResponse('ok'));

    await client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text', timeout: 5000 });

    // The adapter receives the signal via fetch options
    const fetchOptions = mockFetch.mock.calls[0][1];
    expect(fetchOptions.signal).toBeInstanceOf(AbortSignal);
  });

  it('chatStream passes custom maxTokens to adapter', async () => {
    const lmClient = createClient('lmstudio');
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":""}}]}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      body: stream,
    });

    for await (const chunk of lmClient.chatStream('http://localhost:1234', 'mistral', [], { responseFormat: 'text', maxOutputTokens: 8192 })) { void chunk; }

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.max_tokens).toBe(8192);
  });

  it('classifyError says "cancelled" when external signal is aborted', async () => {
    const controller = new AbortController();

    // Simulate browser AbortError: Error subclass with name 'AbortError'.
    // Node.js DOMException doesn't extend Error, so classifyError's
    // instanceof Error check would fail. Use plain Error with name override.
    const abortError = Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' });

    mockFetch.mockImplementation(() => {
      controller.abort();
      return Promise.reject(abortError);
    });

    await expect(
      client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text', signal: controller.signal }),
    ).rejects.toThrow('cancelled');
  });

  it('classifies native transport cancellation without misreporting an owned timeout', async () => {
    const abortError = Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' });
    mockFetch.mockRejectedValueOnce(abortError);

    // The client's timer did not expire and neither owned signal was aborted.
    await expect(
      client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text' }),
    ).rejects.toMatchObject({ kind: 'cancelled', retryable: false, cause: abortError });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('retry backoff delays by 1000 * attempt ms', async () => {
    vi.useFakeTimers();

    mockFetch
      .mockRejectedValueOnce(new TypeError('connection refused'))
      .mockResolvedValueOnce(ollamaGenerateResponse('recovered'));

    const generatePromise = client.generate('http://localhost:11434', 'llama3', 'prompt', { responseFormat: 'text' });

    // The retry delay is 1000 * attempt (attempt=1) = 1000ms
    // After the first failure, the client awaits a 1000ms timer before retrying.
    // fetch should have been called only once at this point.
    await vi.advanceTimersByTimeAsync(500);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Advance past the full backoff delay
    await vi.advanceTimersByTimeAsync(600);
    // Now the retry should have fired
    expect(mockFetch).toHaveBeenCalledTimes(2);

    const result = await generatePromise;
    expect(result).toBe('recovered');

    vi.useRealTimers();
  });
});

// ── generateWithUsage ─────────────────────────────────────────────────────────

describe('LLMClient.generateWithUsage', () => {
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"x":1}' }, finish_reason: 'length' }],
          usage: { prompt_tokens: 40, completion_tokens: 120 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    ) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('returns both text and the server-reported usage', async () => {
    const client = createClient('lmstudio');
    const result = await client.generateWithUsage(
      'http://localhost:1234',
      'test-model',
      'extract these',
      { temperature: 0, responseFormat: 'text', signal: new AbortController().signal },
    );
    expect(result.text).toBe('{"x":1}');
    expect(result.usage).toBeDefined();
    expect(result.usage?.promptTokens).toBe(40);
    expect(result.usage?.completionTokens).toBe(120);
    expect(result.finishReason).toBe('length');
  });
});
