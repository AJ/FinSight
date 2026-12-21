import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@/lib/llm/client';
import { LLMError, type LLMProvider } from '@/lib/llm/types';

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  // Control the client's retry and abort timers while leaving native Response I/O scheduling alone.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function signalOf(options?: RequestInit): AbortSignal {
  if (!options?.signal) throw new Error('Expected request AbortSignal');
  return options.signal;
}
function rejectedBySignal(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}
function success(provider: LLMProvider): Response {
  return new Response(JSON.stringify(provider === 'ollama'
    ? { response: 'recovered', done: true } : { choices: [{ message: { content: 'recovered' }, finish_reason: 'stop' }] }));
}
function generate(provider: LLMProvider, signal?: AbortSignal, timeout = 10) {
  return createClient(provider).generate('http://localhost:1234', 'test-model', 'synthetic prompt', {
    responseFormat: 'text', timeout, signal,
  });
}
// Attach a rejection handler before advancing fake time: no unhandled rejection race.
function outcome<T>(promise: Promise<T>) { return promise.then(value => ({ value }), (error: unknown) => ({ error })); }

async function expectNoTimersAfterSuccessfulResponse() {
  // Persisting the observed token budget queues a zero-delay jsdom Storage event.
  // Flush that event without reaching the client's shortest request deadline.
  await vi.advanceTimersByTimeAsync(1);
  expect(vi.getTimerCount()).toBe(0);
}

describe.each(['lmstudio', 'ollama'] as const)('%s owned timeout/cancellation', provider => {
  it('preserves a native transport cancellation even without a caller signal', async () => {
    const stopped = new DOMException('Transport stopped', 'AbortError');
    fetchMock.mockRejectedValue(stopped);
    expect(await outcome(generate(provider))).toMatchObject({ error: { kind: 'cancelled', retryable: false, cause: stopped } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('retries a real owned timeout once and cleans attempt timers before backoff', async () => {
    let firstSignal: AbortSignal | undefined;
    fetchMock.mockImplementationOnce((_url, options) => {
      firstSignal = signalOf(options); return rejectedBySignal(firstSignal);
    }).mockResolvedValueOnce(success(provider));
    const pending = outcome(generate(provider));
    await vi.advanceTimersByTimeAsync(10);
    expect(firstSignal?.reason).toBeInstanceOf(Error);
    expect(firstSignal?.reason.name).toBe('Error');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1); // Backoff only; timed-out request is cleaned.
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toEqual({ value: 'recovered' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await expectNoTimersAfterSuccessfulResponse();
  });

  it('returns timeout after exactly two expired attempts, preserving the actual reason', async () => {
    const signals: AbortSignal[] = [];
    fetchMock.mockImplementation((_url, options) => {
      const signal = signalOf(options); signals.push(signal); return rejectedBySignal(signal);
    });
    const pending = outcome(generate(provider));
    await vi.advanceTimersByTimeAsync(1020);
    expect(await pending).toMatchObject({ error: { kind: 'timeout', retryable: true, cause: signals[1].reason } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([undefined, 'stop requested', new Error('custom stop'), new LLMError('wrapped stop', 'server-error')])
    ('classifies caller cancellation regardless of reason (%s) without retry', async reason => {
      const controller = new AbortController();
      fetchMock.mockImplementation((_url, options) => rejectedBySignal(signalOf(options)));
      const pending = outcome(generate(provider, controller.signal));
      controller.abort(reason);
      expect(await pending).toMatchObject({ error: { kind: 'cancelled', retryable: false, cause: controller.signal.reason } });
      await vi.advanceTimersByTimeAsync(2000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

  it('does not dispatch an already-cancelled request', async () => {
    const controller = new AbortController(); controller.abort('already stopped');
    expect(await outcome(generate(provider, controller.signal))).toMatchObject({ error: { kind: 'cancelled', cause: 'already stopped' } });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels promptly during retry backoff and removes listeners and timers', async () => {
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    fetchMock.mockRejectedValue(new TypeError('synthetic network failure'));
    const pending = outcome(generate(provider, controller.signal));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort('stop during retry wait');
    expect(await pending).toMatchObject({ error: { kind: 'cancelled', retryable: false } });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const [event, listener] of add.mock.calls) expect(remove).toHaveBeenCalledWith(event, listener);
  });

  it('gives caller cancellation precedence when timeout and stop happen together', async () => {
    const controller = new AbortController();
    fetchMock.mockImplementation((_url, options) => {
      const signal = signalOf(options);
      signal.addEventListener('abort', () => controller.abort('stop at timeout'), { once: true });
      return rejectedBySignal(signal);
    });
    const pending = outcome(generate(provider, controller.signal));
    await vi.advanceTimersByTimeAsync(10);
    expect(await pending).toMatchObject({ error: { kind: 'cancelled', retryable: false } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([200, 500])('recognizes timeouts while reading HTTP %i response bodies, including adapter wrapping', async status => {
    fetchMock.mockImplementationOnce((_url, options) => {
      const signal = signalOf(options);
      return Promise.resolve(new Response(new ReadableStream({ start(controller) {
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      } }), { status, statusText: 'synthetic response' }));
    }).mockResolvedValueOnce(success(provider));
    const pending = outcome(generate(provider));
    await vi.advanceTimersByTimeAsync(10);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toEqual({ value: 'recovered' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await expectNoTimersAfterSuccessfulResponse();
  });

  it('does not accept a late response from an adapter that ignores cancellation', async () => {
    const controller = new AbortController();
    fetchMock.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(success(provider)), 20)));
    const pending = outcome(generate(provider, controller.signal, 100));
    controller.abort('ignore late answer');
    await vi.advanceTimersByTimeAsync(20);
    expect(await pending).toMatchObject({ error: { kind: 'cancelled' } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps timeout classification when error-body reading is wrapped as a server error', async () => {
    fetchMock.mockImplementation((_url, options) => {
      const signal = signalOf(options);
      return Promise.resolve(new Response(new ReadableStream({ start(controller) {
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      } }), { status: 500, statusText: 'synthetic server failure' }));
    });
    const pending = outcome(generate(provider));
    await vi.advanceTimersByTimeAsync(1020);
    expect(await pending).toMatchObject({ error: {
      kind: 'timeout', retryable: true, cause: { name: 'LLMError', kind: 'server-error' },
    } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cleans up after success and does not let a stale attempt timeout affect a retry', async () => {
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const signals: AbortSignal[] = [];
    fetchMock.mockImplementationOnce((_url, options) => {
      signals.push(signalOf(options)); return Promise.reject(new TypeError('network'));
    }).mockImplementationOnce((_url, options) => { signals.push(signalOf(options)); return Promise.resolve(success(provider)); });
    const pending = outcome(generate(provider, controller.signal, 100));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toEqual({ value: 'recovered' });
    expect(signals.every(signal => !signal.aborted)).toBe(true);
    await expectNoTimersAfterSuccessfulResponse();
    for (const [event, listener] of add.mock.calls) expect(remove).toHaveBeenCalledWith(event, listener);
    controller.abort();
    expect(signals.every(signal => !signal.aborted)).toBe(true);
  });

  it.each(['timeout', 'cancel'] as const)('never restarts a partially displayed stream on %s', async mode => {
    const controller = new AbortController();
    fetchMock.mockImplementationOnce((_url, options) => {
      const signal = signalOf(options);
      const wire = provider === 'ollama' ? '{"message":{"content":"partial"},"done":false}\n'
        : 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n';
      return Promise.resolve(new Response(new ReadableStream({ start(stream) {
        stream.enqueue(new TextEncoder().encode(wire));
        signal.addEventListener('abort', () => stream.error(signal.reason), { once: true });
      } })));
    });
    const stream = createClient(provider).chatStream('http://localhost:1234', 'test-model', [], { responseFormat: 'text', timeout: 10, signal: controller.signal })[Symbol.asyncIterator]();
    expect((await stream.next()).value).toMatchObject({ delta: 'partial' });
    const pending = outcome(stream.next());
    if (mode === 'cancel') controller.abort('stop stream');
    else await vi.advanceTimersByTimeAsync(10);
    expect(await pending).toMatchObject({ error: { kind: mode === 'cancel' ? 'cancelled' : 'timeout' } });
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not dispatch a pre-cancelled stream', async () => {
    const controller = new AbortController(); controller.abort(new Error('stop before start'));
    const stream = createClient(provider).chatStream('http://localhost:1234', 'test-model', [], { responseFormat: 'text', signal: controller.signal })[Symbol.asyncIterator]();
    expect(await outcome(stream.next())).toMatchObject({ error: { kind: 'cancelled' } });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cleans up when a caller closes a stream early', async () => {
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const wire = provider === 'ollama' ? '{"message":{"content":"partial"},"done":false}\n'
      : 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n';
    fetchMock.mockResolvedValueOnce(new Response(wire));
    const stream = createClient(provider).chatStream('http://localhost:1234', 'test-model', [], { responseFormat: 'text', signal: controller.signal })[Symbol.asyncIterator]();
    await stream.next();
    expect(stream.return).toBeTypeOf('function');
    await stream.return?.();
    expect(vi.getTimerCount()).toBe(0);
    for (const [event, listener] of add.mock.calls) expect(remove).toHaveBeenCalledWith(event, listener);
  });
});
