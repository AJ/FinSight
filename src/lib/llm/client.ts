import { LLMError } from './types';
import type {
  LLMCallOptions,
  LLMClient,
  LLMProvider,
  ChatChunk,
  ChatStreamOptions,
  ModelInfo,
  StatusResult,
  TokenUsage,
  FinishReason,
} from './types';
import { PROVIDERS } from './types';
import { ollamaAdapter } from './ollamaAdapter';
import { createOpenAIAdapter } from './openaiAdapter';
import { debugLog, debugError, debugWarn } from '@/lib/utils/debug';
import { getBudgetContext, observeRequestUsage, tokenBudgetKey, type BudgetProfile } from './contextWindow';
import { useSettingsStore } from '@/lib/store/settingsStore';

// Usage history improves the next estimate. A full settings store must
// never discard a completed generation or trigger a second model request.
export function saveTokenBudgetProfile(key: string, profile: BudgetProfile): void {
  try {
    useSettingsStore.getState().setTokenBudgetProfile(key, profile);
  } catch {
    debugWarn({ file: 'lib/llm/client.ts', method: 'saveTokenBudgetProfile' },
      'Could not save token statistics. The model response is still available.');
  }
}

// A provider may exhaust its output allowance before producing visible text.
// Keep that reason distinct from an unexplained empty response.
export class OutputLimitError extends LLMError {
  constructor() {
    super('The model reached its output limit before finishing the response.', 'invalid-response');
    this.name = 'OutputLimitError';
  }
}

const GENERATE_TIMEOUT_MS = 15 * 60 * 1000;
const CHAT_STREAM_TIMEOUT_MS = 180 * 1000;

interface RequestAbort {
  signal: AbortSignal;
  hasTimedOut: () => boolean;
  cleanup: () => void;
}

function createAbortSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): RequestAbort {
  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    if (controller.signal.aborted) return;
    timedOut = true;
    controller.abort(new Error('Request timed out'));
  }, timeoutMs);
  const abortFromExternal = () => controller.abort(externalSignal?.reason);

  if (externalSignal) {
    if (externalSignal.aborted) {
      abortFromExternal();
    } else {
      externalSignal.addEventListener('abort', abortFromExternal, { once: true });
    }
  }

  return {
    signal: controller.signal,
    hasTimedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timeoutId);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', abortFromExternal);
      }
    },
  };
}

/**
 * Owned cancellation/timeout state takes precedence over adapter wrapping. Otherwise
 * adapter classifications pass through. Spec §7: timeout/server-unreachable/server-error are transport-
 * retryable; everything else is terminal here (application retry is the retry engine's job).
 */
function classifyError(e: unknown, providerName: string, externalSignal?: AbortSignal, request?: RequestAbort): LLMError {
  if (externalSignal?.aborted) {
    return new LLMError(`${providerName} call was cancelled`, 'cancelled', { cause: e });
  }
  if (request?.signal.aborted && request.hasTimedOut()) {
    return new LLMError(`${providerName} call timed out`, 'timeout', { cause: e });
  }
  if (e instanceof LLMError) return e;

  if (e !== null && typeof e === 'object' && 'name' in e && e.name === 'AbortError') {
    return new LLMError(`${providerName} call was cancelled`, 'cancelled', { cause: e });
  }

  if (e instanceof TypeError) {
    return new LLMError(`${providerName} network error: ${e.message}`, 'server-unreachable', { cause: e });
  }

  const message = e instanceof Error ? e.message : String(e);
  return new LLMError(`${providerName} error: ${message}`, 'unknown', { cause: e });
}

/** Stop promptly during backoff, without retaining attempt timers/listeners. */
function waitForRetry(delayMs: number, providerName: string, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); };
    const cancel = () => {
      cleanup();
      reject(new LLMError(`${providerName} call was cancelled`, 'cancelled', { cause: signal?.reason }));
    };
    const timer = setTimeout(() => { cleanup(); resolve(); }, delayMs);
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
  });
}

const openaiAdapters = new Map<string, ReturnType<typeof createOpenAIAdapter>>();

function getAdapter(provider: LLMProvider) {
  const config = PROVIDERS[provider];
  if (config.adapter === 'ollama') return ollamaAdapter;

  let adapter = openaiAdapters.get(provider);
  if (!adapter) {
    adapter = createOpenAIAdapter({ providerName: config.name });
    openaiAdapters.set(provider, adapter);
  }
  return adapter;
}

export function createClient(provider: LLMProvider): LLMClient {
  const config = PROVIDERS[provider];
  const adapter = getAdapter(provider);

  return {
    async generateWithUsage(baseUrl, model, prompt, options: LLMCallOptions): Promise<{ text: string; usage?: TokenUsage; finishReason: FinishReason }> {
      const temperature = options.temperature ?? 0;
      const stage = options.stage ?? 'unknown';
      const trace = options.diagnostics;
      let lastError: LLMError | null = null;

      const maxAttempts = options.maxAttempts ?? 2;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (options.signal?.aborted) throw classifyError(options.signal.reason, config.name, options.signal);
        const request = createAbortSignal(
          options.timeout ?? GENERATE_TIMEOUT_MS,
          options.signal,
        );
        const { signal, cleanup } = request;
        const startTime = Date.now();
        const transport = trace ? { ...trace, transportAttempt: attempt,
          requestId: `${trace.generationId}:http-${attempt}` } : undefined;

        try {
          signal.throwIfAborted();
          // The surface owns no prompt content: the bare `prompt` (user content) and the
          // caller-supplied `systemPrompt` are forwarded separately — the adapter delivers
          // the system prompt as a system message. No concatenation.
          const result = await adapter.generate(baseUrl, model, prompt, {
            diagnostics: transport,
            temperature,
            topP: options.topP,
            maxOutputTokens: options.maxOutputTokens,
            contextWindow: options.contextWindow,
            responseFormat: options.responseFormat,
            responseSchema: options.responseSchema,
            schemaName: options.schemaName,
            systemPrompt: options.systemPrompt,
            signal,
          });
          signal.throwIfAborted();

          const latency = Date.now() - startTime;
          if (transport) debugLog({ file: 'lib/llm/client.ts', method: 'generateWithUsage' },
            'transport response processed', { ...transport, provider, latencyMilliseconds: latency,
              finishReason: result.finishReason, usage: result.usage });

          if (!result.text || result.text.trim().length === 0) {
            if (result.finishReason === 'length') throw new OutputLimitError();
            debugError({ file: 'lib/llm/client.ts', method: 'generateWithUsage' }, 'LLMClient.generate', `Empty response [${stage}] model: ${model}`);
            throw new LLMError(`LLM returned empty response [${stage}] (model: ${model})`, 'unknown');
          }

          if (!transport && result.usage) {
            debugLog({ file: 'lib/llm/client.ts', method: 'generateWithUsage' }, 'generation usage',
              { provider, stage, ...result.usage, latencyMilliseconds: latency },
            );
          }

          const budget = getBudgetContext({ provider, baseUrl, model }, stage, temperature, options.topP, options.budgetSessionId);
          saveTokenBudgetProfile(tokenBudgetKey(budget.identity), observeRequestUsage({
            profile: budget.profile, messages: [
              ...(options.systemPrompt ? [{ role: 'system', content: options.systemPrompt }] : []),
              { role: 'user', content: prompt },
            ], usage: result.usage, finished: result.finishReason === 'stop', usable: false, sessionId: options.budgetSessionId,
          }));

          return { text: result.text.trim(), usage: result.usage, finishReason: result.finishReason };
        } catch (e: unknown) {
          const error = classifyError(e, config.name, options.signal, request);
          if (transport) debugLog({ file: 'lib/llm/client.ts', method: 'generateWithUsage' },
            'transport attempt failed', { ...transport, kind: error.kind,
              retryAvailable: !options.signal?.aborted && error.retryable && attempt < maxAttempts });

          if (options.signal?.aborted) throw error;
          if (!error.retryable) throw error;
          if (attempt === maxAttempts) throw error;

          lastError = error;
        } finally {
          cleanup();
        }
        await waitForRetry(1000 * attempt, config.name, options.signal);
      }

      throw lastError ?? new LLMError('Unexpected retry loop exit', 'unknown');
    },

    async generate(baseUrl, model, prompt, options: LLMCallOptions): Promise<string> {
      return (await this.generateWithUsage(baseUrl, model, prompt, options)).text;
    },

    async *chatStream(baseUrl, model, messages, options: ChatStreamOptions): AsyncIterable<ChatChunk> {
      // Frozen (spec §12): chat temperature default 0.7; chat always passes 0.05.
      const temperature = options.temperature ?? 0.7;
      const request = createAbortSignal(
        options.timeout ?? CHAT_STREAM_TIMEOUT_MS,
        options.signal,
      );
      const { signal, cleanup } = request;

      try {
        signal.throwIfAborted();
        // No systemPrompt here — chat supplies its own system message inside `messages`;
        // the surface forwards the array unchanged (spec §10).
        const stream = adapter.chatStream(baseUrl, model, messages, {
          temperature,
          topP: options.topP,
          maxOutputTokens: options.maxOutputTokens,
          contextWindow: options.contextWindow,
          responseFormat: options.responseFormat,
          signal,
        });

        for await (const chunk of stream) {
          signal.throwIfAborted();
          if (chunk.usage) {
            const budget = getBudgetContext({ provider, baseUrl, model }, options.stage ?? 'unknown', temperature, options.topP);
            saveTokenBudgetProfile(tokenBudgetKey(budget.identity), observeRequestUsage({
              profile: budget.profile, messages, usage: chunk.usage, finished: chunk.finishReason === 'stop', usable: false,
            }));
          }
          yield chunk;
        }
        signal.throwIfAborted();
      } catch (e: unknown) {
        throw classifyError(e, config.name, options.signal, request);
      } finally {
        cleanup();
      }
    },

    async listModels(baseUrl: string, selectedModel?: string, externalSignal?: AbortSignal): Promise<ModelInfo[]> {
      const { signal, cleanup } = createAbortSignal(5000, externalSignal);
      try {
        signal.throwIfAborted();
        const models = await adapter.listModels(baseUrl, signal, selectedModel);
        signal.throwIfAborted();
        return models;
      } catch (error) {
        if (externalSignal?.aborted) throw new LLMError('Model discovery cancelled', 'cancelled');
        if (signal.aborted) throw new LLMError('Model discovery timed out', 'timeout');
        throw classifyError(error, config.name, externalSignal);
      } finally {
        cleanup();
      }
    },

    async checkStatus(baseUrl: string, selectedModel?: string): Promise<StatusResult> {
      const { signal, cleanup } = createAbortSignal(5000);
      try {
        return await adapter.checkStatus(baseUrl, signal, selectedModel);
      } finally {
        cleanup();
      }
    },
  };
}
