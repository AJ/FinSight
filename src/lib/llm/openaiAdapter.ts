import type { AdapterOptions, TokenUsage, LLMAdapter, FinishReason, ModelInfo } from './types';
import { LLMError, type FailureKind } from './types';
import { assertStructuredOptions, statusToKind } from './adapterRequestValidation';
import { ENFORCE_JSON_SCHEMA_ON_WIRE } from './types';
import { debugWarn, debugError, debugLog } from '@/lib/utils/debug';
import { diagnosticHeaders } from './requestDiagnostics';
import { generationFinish, streamRecord, streamUsage, optionalTokenCount, readSuccessfulJson, requireResponseObject, requireResponseText } from './responseValidation';
import { readStreamLines } from './streamReaderCleanup';

export function openAIResponseFormat(
  options: Pick<AdapterOptions, 'responseFormat' | 'responseSchema' | 'schemaName'>,
  enforceSchema: boolean,
) {
  if (!enforceSchema || options.responseFormat !== 'json') return undefined;
  return {
    type: 'json_schema',
    json_schema: {
      name: options.schemaName,
      strict: false,
      schema: options.responseSchema,
    },
  };
}

/**
 * The provider's reply was a non-OK response. Derive a failure kind: start from
 * the HTTP status, then override to model-missing when the body says the model
 * is not loaded / not found / unloaded (these appear at various status codes).
 */
function classifyProviderError(responseText: string, status: number): FailureKind {
  let kind = statusToKind(status);
  const lower = responseText.toLowerCase();
  // Some engines wrap generation/parser failures in HTTP 400. This is not a
  // malformed application request, nor a reason to repeat it automatically.
  if (lower.includes('model produced output that does not match the expected peg-native format')) {
    return 'server-output-error';
  }
  if (lower.includes('not found') || lower.includes('failed to load') || lower.includes('unloaded')) {
    kind = 'model-missing';
  }
  return kind;
}

function parseProviderError(responseText: string, providerName: string): string {
  try {
    const parsed = JSON.parse(responseText);
    if (parsed.error) {
      const msg = typeof parsed.error === 'string'
        ? parsed.error.toLowerCase()
        : parsed.error.message?.toLowerCase() || '';

      if (msg.includes('failed to load model') || msg.includes('model not found')) {
        return `Model failed to load in ${providerName}. Please ensure the model is downloaded and ${providerName} is running.`;
      }
      if (msg.includes('model is unloaded') || msg.includes('unloaded')) {
        return `The model was unloaded. Please reload it in ${providerName} and try again.`;
      }

      const displayMsg = typeof parsed.error === 'string'
        ? parsed.error
        : parsed.error.message || 'Unknown error';
      return `${providerName} error: ${displayMsg}`;
    }
  } catch {
    const lower = responseText.toLowerCase();
    if (lower.includes('unloaded')) {
      return `The model was unloaded. Please reload it in ${providerName} and try again.`;
    }
    if (lower.includes('failed to load')) {
      return `Model failed to load in ${providerName}. Please ensure the model is downloaded and ${providerName} is running.`;
    }
  }
  return `${providerName} request failed. Please check if ${providerName} is running and the model is loaded.`;
}

export interface OpenAIAdapterConfig {
  providerName: string;
}

interface Catalog {
  models: ModelInfo[];
  embeddingsOnly: boolean;
}

function parseModelCatalog(value: unknown, field: 'models' | 'data'): Catalog | null {
  if (!value || typeof value !== 'object') return null;
  const entries = (value as Record<string, unknown>)[field];
  if (!Array.isArray(entries)) return null;
  const models: ModelInfo[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') return null;
    if ('type' in entry && entry.type === 'embedding') continue;
    const id = field === 'models'
      ? ('key' in entry && typeof entry.key === 'string' && entry.key) || ('id' in entry && entry.id)
      : 'id' in entry && entry.id;
    if (typeof id !== 'string' || !id) return null;
    const instances = 'loaded_instances' in entry && Array.isArray(entry.loaded_instances) ? entry.loaded_instances : [];
    const instance = instances[0];
    const config = instance && typeof instance === 'object' && 'config' in instance ? instance.config : undefined;
    const candidate = config && typeof config === 'object' && 'context_length' in config ? config.context_length : undefined;
    const contextLength = typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0 ? candidate : undefined;
    models.push({ id, contextLength });
  }
  return { models, embeddingsOnly: entries.length > 0 && models.length === 0 };
}

async function fetchModelCatalog(baseUrl: string, signal: AbortSignal,
  endpoint: '/api/v1/models' | '/v1/models'): Promise<Catalog | null> {
  const res = await fetch(`${baseUrl}${endpoint}`, { signal, cache: 'no-store' });
  if (!res.ok) return null;
  const value: unknown = await res.json();
  return parseModelCatalog(value, endpoint === '/api/v1/models' ? 'models' : 'data');
}

export function createOpenAIAdapter(config: OpenAIAdapterConfig): LLMAdapter {
  return {
    async generate(baseUrl, model, prompt, options) {
      assertStructuredOptions(options);
      // System prompt delivered as a real system-role message, not concatenated into the
      // user prompt (spec §8, bug 17).
      const messages: { role: string; content: string }[] = [];
      if (options.systemPrompt) {
        messages.push({ role: 'system', content: options.systemPrompt });
      }
      messages.push({ role: 'user', content: prompt });

      const body: Record<string, unknown> = {
        model,
        messages,
        stream: false,
        temperature: options.temperature,
      };
      if (options.maxOutputTokens !== undefined) {
        body.max_tokens = options.maxOutputTokens;
      }
      if (options.topP != null) {
        body.top_p = options.topP;
      }
      body.response_format = openAIResponseFormat(options, ENFORCE_JSON_SCHEMA_ON_WIRE);

      if (options.diagnostics) debugLog({ file: 'lib/llm/openaiAdapter.ts', method: 'generate' }, 'HTTP dispatch', options.diagnostics);
      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...diagnosticHeaders(options.diagnostics) },
        signal: options.signal,
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const text = await res.text().catch(() => res.statusText);
        throw new LLMError(
          parseProviderError(text, config.providerName),
          classifyProviderError(text, res.status),
        );
      }

      const data = requireResponseObject(await readSuccessfulJson(res, config.providerName), config.providerName, 'body');
      if (!Array.isArray(data.choices) || data.choices.length === 0) {
        throw new LLMError(`${config.providerName} returned an invalid response: choices must contain a result.`, 'invalid-response');
      }
      const choice = requireResponseObject(data.choices[0], config.providerName, 'choices[0]');
      const message = requireResponseObject(choice.message, config.providerName, 'choices[0].message');
      const text = requireResponseText(message.content, config.providerName, 'choices[0].message.content');
      const finishReason = generationFinish(config.providerName, choice.finish_reason);

      if (!text || text.trim().length === 0) {
        debugError({ file: 'lib/llm/openaiAdapter.ts', method: 'generate', sensitive: true }, 'OpenAIAdapter.generate', `Empty response from ${config.providerName}:\nModel: ${model},\nHTTP Status: ${res.status},\nRequest Messages: ${JSON.stringify((body.messages as { role: string; content: string }[] | undefined)?.map(m => ({ role: m.role, contentLength: m.content?.length ?? 0 })))},\nRequest Temperature: ${body.temperature},\nRequest Max Tokens: ${body.max_tokens ?? 'unset'},\nChoices Count: ${data.choices.length},\nFirst Choice Keys: ${Object.keys(choice).join(', ')},\nMessage Keys: ${Object.keys(message).join(', ')},\nContent Null: ${message.content == null},\nFinish Reason: ${choice.finish_reason ?? 'none'}`);
      }

      const usageRecord = data.usage == null ? undefined : requireResponseObject(data.usage, config.providerName, 'usage');
      const usage: TokenUsage | undefined = usageRecord
        ? { promptTokens: optionalTokenCount(usageRecord.prompt_tokens, config.providerName, 'usage.prompt_tokens'),
            completionTokens: optionalTokenCount(usageRecord.completion_tokens, config.providerName, 'usage.completion_tokens') }
        : undefined;

      return { text, usage, finishReason };
    },

    async *chatStream(baseUrl, model, messages, options) {
      assertStructuredOptions(options);
      const body: Record<string, unknown> = {
        model,
        messages,
        stream: true,
        temperature: options.temperature,
      };
      if (options.maxOutputTokens !== undefined) {
        body.max_tokens = options.maxOutputTokens;
      }
      if (options.topP != null) {
        body.top_p = options.topP;
      }

      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: options.signal,
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const text = await res.text().catch(() => res.statusText);
        throw new LLMError(
          parseProviderError(text, config.providerName),
          classifyProviderError(text, res.status),
        );
      }
      if (!res.body) throw new Error(`No response body from ${config.providerName}`);

      let usage: TokenUsage | undefined;
      let finishReason: FinishReason = null;
      for await (const line of readStreamLines(res.body)) {
        // Comments and event metadata are not response data.
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') break;
        const parsed = streamRecord(data, config.providerName);
        if (parsed.error) throw new LLMError(parseProviderError(data, config.providerName), classifyProviderError(data, 500));
        if (parsed.usage && typeof parsed.usage === 'object') {
          const counts = parsed.usage as Record<string, unknown>;
          usage = streamUsage(counts.prompt_tokens, counts.completion_tokens) ?? usage;
        }
        if (parsed.choices == null && parsed.usage != null) continue;
        if (!Array.isArray(parsed.choices)) throw new LLMError('Invalid stream choices.', 'invalid-response');
        if (!parsed.choices.length) continue;
        const choice = requireResponseObject(parsed.choices[0], config.providerName, 'choice');
        if (choice.finish_reason != null) finishReason = generationFinish(config.providerName, choice.finish_reason);
        if (choice.delta == null && choice.finish_reason != null) continue;
        const delta = requireResponseObject(choice.delta, config.providerName, 'delta');
        yield { delta: delta.content == null ? '' : requireResponseText(delta.content, config.providerName, 'content'), done: false };
      }
      // Providers can send counters more than once. Report them only at the end.
      yield { delta: '', done: true, usage, finishReason };
    },

    async listModels(baseUrl, signal) {
      signal.throwIfAborted();
      // LM Studio's endpoints already return context_length natively, so the
      // selectedModel hint (3rd param on the interface) is not needed here and is
      // omitted — a narrower signature still satisfies LLMAdapter.listModels.
      // Try native LM Studio API for richer model info (context_length)
      try {
        const native = await fetchModelCatalog(baseUrl, signal, '/api/v1/models');
        if (native && (native.models.length || native.embeddingsOnly)) return native.models;
      } catch (error) {
        if (signal.aborted) throw error;
        // Fall through to OpenAI-compatible endpoint
      }

      // Fallback: OpenAI-compatible endpoint (model IDs only, no context_length)
      try {
        signal.throwIfAborted();
        return (await fetchModelCatalog(baseUrl, signal, '/v1/models'))?.models ?? [];
      } catch (error) {
        if (signal.aborted) throw error;
        debugWarn({ file: 'lib/llm/openaiAdapter.ts', method: 'listModels', sensitive: true }, config.providerName, 'listModels failed:', error);
        return [];
      }
    },

    async checkStatus(baseUrl, signal) {
      try {
        const compatible = await fetchModelCatalog(baseUrl, signal, '/v1/models');
        if (!compatible) return { connected: false, models: [], selectedModel: null };
        let native: Catalog | null = null;
        try {
          native = await fetchModelCatalog(baseUrl, signal, '/api/v1/models');
        } catch {
          // checkStatus owns a timeout. Optional details cannot invalidate a successful probe.
        }
        const catalog = native && (native.models.length || native.embeddingsOnly) ? native : compatible;
        const { models } = catalog;
        if (catalog.embeddingsOnly) return { connected: true, models, selectedModel: null, embeddingsOnly: true };
        return { connected: true, models, selectedModel: models[0]?.id ?? null };
      } catch {
        return { connected: false, models: [], selectedModel: null };
      }
    },
  };
}
