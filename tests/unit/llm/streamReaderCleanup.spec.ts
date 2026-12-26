import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOpenAIAdapter } from '@/lib/llm/openaiAdapter';
import { createClient } from '@/lib/llm/client';
import { ollamaAdapter } from '@/lib/llm/ollamaAdapter';

const fetchMock = vi.fn<typeof fetch>();
const encoder = new TextEncoder();
const options = () => ({ temperature: 0, responseFormat: 'text' as const, signal: new AbortController().signal });

beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { vi.unstubAllGlobals(); });

describe.each(['lmstudio', 'ollama'] as const)('%s response-body ownership', provider => {
  const adapter = provider === 'lmstudio' ? createOpenAIAdapter({ providerName: 'LM Studio' }) : ollamaAdapter;
  const delta = provider === 'lmstudio' ? 'data: {"choices":[{"delta":{"content":"first"}}]}\n\n'
    : '{"message":{"content":"first"},"done":false}\n';
  const terminal = provider === 'lmstudio'
    ? 'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\ndata: [DONE]\n\n'
    : '{"message":{"content":""},"done":true,"done_reason":"stop","prompt_eval_count":3,"eval_count":2}\n';
  const failure = provider === 'lmstudio' ? 'data: {"error":"stream failed"}\n\n' : '{"error":"stream failed"}\n';

  function response(wire: string, cancel: () => void | Promise<void>, close = false): Response {
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encoder.encode(wire)); if (close) controller.close(); },
      cancel,
    }));
  }

  it.each(['broken', 'wrong type'])('rejects %s content without joining unrelated fragments', async kind => {
    const cancel = vi.fn();
    const invalid = kind === 'broken' ? (provider === 'lmstudio' ? 'data: {\n\n' : '{\n')
      : delta.replace('"first"', '42');
    fetchMock.mockResolvedValueOnce(response(delta + invalid + delta + terminal, cancel));
    const iterator = adapter.chatStream('http://localhost:1234', 'model', [], options())[Symbol.asyncIterator]();
    expect((await iterator.next()).value.delta).toBe('first');
    await expect(iterator.next()).rejects.toMatchObject({ kind: 'invalid-response' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('keeps completed text when optional usage is invalid', async () => {
    fetchMock.mockResolvedValueOnce(response(delta + terminal.replace(':2}', ':-2}'), vi.fn()));
    const chunks = [];
    for await (const c of adapter.chatStream('http://localhost:1234', 'model', [], options())) chunks.push(c);
    expect(chunks.map(c => c.delta).join('')).toBe('first');
    expect(chunks.at(-1)?.finishReason).toBe('stop');
    expect(chunks.some(c => c.usage)).toBe(false);
  });

  it('propagates cancellation while waiting for the next part of a response', async () => {
    const controller = new AbortController();
    fetchMock.mockImplementationOnce(async (_url, init) => {
      const signal = init?.signal;
      if (!signal) throw new Error('Missing request signal');
      return new Response(new ReadableStream<Uint8Array>({
        start(body) {
          body.enqueue(encoder.encode(delta));
          signal.addEventListener('abort', () => body.error(signal.reason), { once: true });
        },
      }));
    });
    const stream = createClient(provider).chatStream('http://localhost:1234', 'model', [], {
      responseFormat: 'text', signal: controller.signal,
    });
    const iterator = stream[Symbol.asyncIterator]();
    expect((await iterator.next()).value.delta).toBe('first');
    const pending = iterator.next();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ kind: 'cancelled', retryable: false });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('cancels an open body when the consumer returns after the first delta', async () => {
    const cancel = vi.fn();
    fetchMock.mockResolvedValueOnce(response(delta, cancel));
    const iterator = adapter.chatStream('http://localhost:1234', 'test-model', [], options())[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ delta: 'first', done: false });
    await iterator.return?.();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('cancels unread body data after a terminal protocol event while preserving usage', async () => {
    const cancel = vi.fn();
    fetchMock.mockResolvedValueOnce(response(delta + terminal, cancel));
    const chunks = [];
    for await (const chunk of adapter.chatStream('http://localhost:1234', 'test-model', [], options())) chunks.push(chunk);
    expect(chunks.at(-1)).toMatchObject({ done: true, usage: { promptTokens: 3, completionTokens: 2 } });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('does not cancel a body that reached normal EOF', async () => {
    const cancel = vi.fn();
    fetchMock.mockResolvedValueOnce(response(delta, cancel, true));
    const chunks = [];
    for await (const chunk of adapter.chatStream('http://localhost:1234', 'test-model', [], options())) chunks.push(chunk);
    expect(chunks.at(-1)).toMatchObject({ done: true });
    expect(cancel).not.toHaveBeenCalled();
  });

  it('preserves the original stream error when cancellation also fails', async () => {
    const cancel = vi.fn(() => Promise.reject(new Error('cancel failed')));
    fetchMock.mockResolvedValueOnce(response(delta + failure, cancel));
    const consume = async () => {
      for await (const chunk of adapter.chatStream('http://localhost:1234', 'test-model', [], options())) void chunk;
    };
    await expect(consume()).rejects.toThrow('stream failed');
    expect(cancel).toHaveBeenCalledOnce();
  });
});
