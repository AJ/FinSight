import type {
  AdapterOptions,
  ModelInfo,
  TokenUsage,
  LLMAdapter,
} from './types';
import { LLMError } from './types';
import { assertStructuredOptions, statusToKind } from './adapterRequestValidation';
import { ENFORCE_JSON_SCHEMA_ON_WIRE } from './types';
import { debugWarn, debugError, debugLog } from '@/lib/utils/debug';
import { diagnosticHeaders } from './requestDiagnostics';
import { generationFinish, streamRecord, streamUsage, optionalTokenCount, readSuccessfulJson, requireResponseObject, requireResponseText } from './responseValidation';
import { readStreamLines } from './streamReaderCleanup';

export function ollamaResponseFormat(
  options: Pick<AdapterOptions, 'responseFormat' | 'responseSchema'>,
  enforceSchema: boolean,
) {
  return enforceSchema && options.responseFormat === 'json' ? options.responseSchema : undefined;
}

function parseNumCtx(parameters: string | undefined): number | undefined {
  if (!parameters) return undefined;
  const match = parameters.match(/num_ctx\s+(\d+)/);
  return match ? Number.parseInt(match[1], 10) : undefined;
}

function parseArchContextLength(
  modelInfo: Record<string, unknown> | undefined,
): number | undefined {
  if (!modelInfo) return undefined;
  for (const [key, value] of Object.entries(modelInfo)) {
    if (key.endsWith('.context_length') && typeof value === 'number')
      return value;
  }
  return undefined;
}

async function fetchModelContextLength(
  baseUrl: string,
  modelName: string,
  signal: AbortSignal,
): Promise<number | undefined> {
  try {
    signal.throwIfAborted();
    const res = await fetch(`${baseUrl}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: modelName }),
      signal,
    });
    if (!res.ok) return undefined;
    const data = await res.json();
    return (
      parseNumCtx(data.parameters) ?? parseArchContextLength(data.model_info)
    );
  } catch (error) {
    if (signal.aborted) throw error;
    return undefined;
  }
}

function parseOllamaCatalog(value: unknown): ModelInfo[] | null {
  if (!value || typeof value !== 'object' || !('models' in value) || !Array.isArray(value.models)) return null;
  const models: ModelInfo[] = [];
  for (const entry of value.models) {
    if (!entry || typeof entry !== 'object' || !('name' in entry) || typeof entry.name !== 'string' || !entry.name) return null;
    models.push({ id: entry.name });
  }
  return models;
}

async function fetchOllamaCatalog(baseUrl: string, signal: AbortSignal): Promise<ModelInfo[] | null> {
  const res = await fetch(`${baseUrl}/api/tags`, { signal, cache: 'no-store' });
  if (!res.ok) return null;
  return parseOllamaCatalog(await res.json());
}

async function enrichSelectedOllamaModel(baseUrl: string, signal: AbortSignal,
  models: ModelInfo[], selectedModel?: string): Promise<ModelInfo[]> {
  if (!selectedModel) return models;
  const index = models.findIndex(model => model.id === selectedModel);
  if (index < 0) return models;
  const contextLength = await fetchModelContextLength(baseUrl, selectedModel, signal);
  if (contextLength !== undefined) models[index] = { id: selectedModel, contextLength };
  return models;
}

export const ollamaAdapter: LLMAdapter = {
  async generate(baseUrl, model, prompt, options) {
    assertStructuredOptions(options);
    const ollamaOptions: Record<string, unknown> = {
      temperature: options.temperature,
    };
    if (options.contextWindow) {
      ollamaOptions.num_ctx = options.contextWindow;
    }
    if (options.topP != null) {
      ollamaOptions.top_p = options.topP;
    }
    if (options.maxOutputTokens !== undefined) {
      ollamaOptions.num_predict = options.maxOutputTokens;
    }

    const body: Record<string, unknown> = {
      model,
      prompt,
      stream: false,
      keep_alive: '10m',
      options: ollamaOptions,
    };
    body.format = ollamaResponseFormat(options, ENFORCE_JSON_SCHEMA_ON_WIRE);
    // System prompt delivered as a real system message (Ollama `system` field), not
    // concatenated into the user prompt (spec §8, bug 17).
    if (options.systemPrompt) {
      body.system = options.systemPrompt;
    }

    if (options.diagnostics) debugLog({ file: 'lib/llm/ollamaAdapter.ts', method: 'generate' }, 'HTTP dispatch', options.diagnostics);
    const res = await fetch(`${baseUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...diagnosticHeaders(options.diagnostics) },
      signal: options.signal,
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => res.statusText);
      throw new LLMError(`Ollama generate error: ${text}`, statusToKind(res.status));
    }

    const data = requireResponseObject(await readSuccessfulJson(res, 'Ollama'), 'Ollama', 'body');
    const text = requireResponseText(data.response, 'Ollama', 'response');

    if (!text || text.trim().length === 0) {
      debugError({ file: 'lib/llm/ollamaAdapter.ts', method: 'generate', sensitive: true }, 'OllamaAdapter.generate', `Empty response from Ollama:\nModel: ${model},\nDone: ${data.done},\nEval Count: ${data.eval_count ?? 'none'},\nPrompt Eval Count: ${data.prompt_eval_count ?? 'none'},\nTotal Duration: ${data.total_duration ?? 'none'},\nLoad Duration: ${data.load_duration ?? 'none'},\nResponse Keys: ${Object.keys(data).join(', ')}`);
    }

    const usage: TokenUsage | undefined =
      data.prompt_eval_count != null
        ? {
            promptTokens: optionalTokenCount(data.prompt_eval_count, 'Ollama', 'prompt_eval_count'),
            completionTokens: optionalTokenCount(data.eval_count, 'Ollama', 'eval_count'),
          }
        : undefined;

    const finishReason = generationFinish('Ollama', data.done_reason, data.done);
    return { text, usage, finishReason };
  },

  async *chatStream(baseUrl, model, messages, options) {
    assertStructuredOptions(options);
    const ollamaOptions: Record<string, unknown> = {
      temperature: options.temperature,
    };
    if (options.contextWindow) {
      ollamaOptions.num_ctx = options.contextWindow;
    }
    if (options.topP != null) {
      ollamaOptions.top_p = options.topP;
    }
    if (options.maxOutputTokens !== undefined) {
      ollamaOptions.num_predict = options.maxOutputTokens;
    }

    const res = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: options.signal,
      body: JSON.stringify({
        model,
        messages,
        stream: true,
        keep_alive: '10m',
        options: ollamaOptions,
      }),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => res.statusText);
      throw new LLMError(`Ollama chat error: ${text}`, statusToKind(res.status));
    }
    if (!res.body) throw new Error('No response body from Ollama');

    for await (const line of readStreamLines(res.body)) {
      const parsed = streamRecord(line, 'Ollama');
      if (parsed.error) throw new LLMError(`Ollama chat error: ${String(parsed.error)}`, 'server-error');
      const done = parsed.done === true;
      if ((parsed.done !== undefined && typeof parsed.done !== 'boolean') || (!done && parsed.done_reason != null)) {
        throw new LLMError('Invalid Ollama stream completion.', 'invalid-response');
      }
      const message = done && parsed.message == null ? {} : requireResponseObject(parsed.message, 'Ollama', 'message');
      const delta = message.content == null ? '' : requireResponseText(message.content, 'Ollama', 'content');
      if (done) {
        yield { delta, done, finishReason: generationFinish('Ollama', parsed.done_reason, true),
          usage: streamUsage(parsed.prompt_eval_count, parsed.eval_count) };
        return;
      }
      yield { delta, done };
    }
    yield { delta: '', done: true, finishReason: null };
  },

  async listModels(baseUrl, signal, selectedModel) {
    try {
      signal.throwIfAborted();
      const models = await fetchOllamaCatalog(baseUrl, signal);
      return models ? enrichSelectedOllamaModel(baseUrl, signal, models, selectedModel) : [];
    } catch (error) {
      if (signal.aborted) throw error;
      debugWarn({ file: 'lib/llm/ollamaAdapter.ts', method: 'listModels', sensitive: true }, 'OllamaAdapter', 'listModels failed:', error);
      return [];
    }
  },

  async checkStatus(baseUrl, signal, selectedModel) {
    try {
      const catalog = await fetchOllamaCatalog(baseUrl, signal);
      if (!catalog) return { connected: false, models: [], selectedModel: null };
      // The tags endpoint already established connectivity. A slow /api/show
      // only leaves capacity unknown. listModels still honours caller cancellation.
      const models = await enrichSelectedOllamaModel(baseUrl, signal, catalog, selectedModel).catch(() => catalog);
      return {
        connected: true,
        models,
        selectedModel: models[0]?.id ?? null,
      };
    } catch {
      return { connected: false, models: [], selectedModel: null };
    }
  },
};
