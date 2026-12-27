import { getClient } from '@/lib/llm';
import type { LLMProvider } from '@/lib/llm/types';
import type { LLMStatus } from '@/types';
import { confirmRemoteUrl, isRemoteUrlConfirmed, normalizeLlmBaseUrl, useSettingsStore, validateLlmServerUrl } from '@/lib/store/settingsStore';
import type { ModelInfo } from '@/lib/llm/types';
import { publishVerifiedConnection, useLLMConnectionStore } from '@/lib/store/llmConnectionStore';

export type ServerCandidate = { provider: LLMProvider; baseUrl: string };
export type PreparedServer = ServerCandidate & { isRemote: boolean };

export function prepareServerConnection(provider: LLMProvider, input: string):
  | { ok: true; server: PreparedServer }
  | { ok: false; error: string } {
  const validation = validateLlmServerUrl(input);
  if (!validation.valid) return { ok: false, error: validation.error ?? 'Invalid server URL.' };
  return { ok: true, server: { provider, baseUrl: validation.sanitized, isRemote: validation.isRemote } };
}

export function needsRemoteConfirmation(server: PreparedServer): boolean {
  return server.isRemote && !isRemoteUrlConfirmed(server.baseUrl);
}

export function rememberRemoteServer(server: PreparedServer): void {
  if (server.isRemote) confirmRemoteUrl(server.baseUrl);
}

// A candidate check never reads or mutates the saved runtime. This prevents a failed
// or superseded connection attempt from changing the server used by the rest of the app.
export function probeServerConnection(server: ServerCandidate, model?: string): Promise<LLMStatus> {
  return getClient(server.provider).checkStatus(server.baseUrl, model);
}

export function activateVerifiedServer(
  server: ServerCandidate,
  model: string,
  status: LLMStatus,
): void {
  if (!status.connected) throw new Error('Cannot activate a failed server check.');
  const selected = status.models.find(item => item.id === model);
  if (!selected) throw new Error('The selected model is absent from the verified server catalog.');
  const runtime = { provider: server.provider, baseUrl: server.baseUrl, model };
  const previous = useSettingsStore.getState();
  const capacity = selected.contextLength ?? null;
  if (previous.llmProvider !== runtime.provider || previous.llmServerUrl !== runtime.baseUrl
    || previous.llmModel !== model || previous.llmModelContextLength !== capacity) {
    try {
      previous.activateLLMRuntime(runtime, capacity);
    } catch {
      // Zustand updates memory before the synchronous localStorage write. Restore
      // the active destination even if storage still refuses the rollback write.
      try {
        useSettingsStore.setState({
          llmProvider: previous.llmProvider, llmServerUrl: previous.llmServerUrl,
          llmModel: previous.llmModel, llmModelContextLength: previous.llmModelContextLength,
        });
      } catch {
        // The original persisted value survived the rejected first write.
      }
      throw new Error('The server responded, but FinSight couldn’t save the new settings. Your previous settings are still in use.');
    }
  }
  const latest = useLLMConnectionStore.getState();
  if (latest.status === status && status.selectedModel === model
    && latest.cachedModel === model && latest.cachedUrl === server.baseUrl
    && latest.cachedProvider === server.provider) return;
  publishVerifiedConnection(runtime, { ...status, selectedModel: model });
}

export function selectVerifiedModel(
  catalog: { provider: LLMProvider; baseUrl: string; models: ModelInfo[]; onError?: (message: string) => void },
  model: string,
): boolean {
  const saved = useSettingsStore.getState();
  const latest = useLLMConnectionStore.getState();
  if (latest.isLoading || !latest.status?.connected || latest.status.models !== catalog.models
    || saved.llmProvider !== catalog.provider
    || normalizeLlmBaseUrl(saved.llmServerUrl) !== normalizeLlmBaseUrl(catalog.baseUrl)
    || !catalog.models.some(item => item.id === model)) return false;
  try {
    activateVerifiedServer(catalog, model, latest.status);
    return true;
  } catch (cause) {
    catalog.onError?.(cause instanceof Error ? cause.message : 'Could not save the model.');
    return false;
  }
}
