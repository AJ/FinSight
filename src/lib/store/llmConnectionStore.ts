/**
 * Centralized LLM connection status management.
 *
 * Features:
 * - Single source of truth for connection status
 * - Deduplicates in-flight requests (only one check at a time)
 * - TTL-based caching (avoid excessive checks)
 * - Auto-invalidates when URL, provider, or model changes
 * - Shared across all components
 */

import { create } from 'zustand';
import { checkLLMStatus } from '@/lib/llm/checkStatus';
import { getLlmRuntime, sameLlmRuntime, useSettingsStore } from '@/lib/store/settingsStore';
import type { LLMStatus } from '@/types';
import type { LLMProvider } from '@/lib/llm/types';

const CONNECTION_TTL = 30 * 1000; // 30 seconds

interface LLMConnectionState {
  // Current status
  status: LLMStatus | null;
  isLoading: boolean;
  lastChecked: number | null;
  error: string | null;

  // Track what the cache is for (for auto-invalidation)
  cachedUrl: string | null;
  cachedProvider: LLMProvider | null;
  cachedModel: string | null;

  // In-flight promise to deduplicate concurrent checks
  inFlightPromise: Promise<LLMStatus> | null;
  inFlightKey: string | null;

  // Actions
  checkConnection: (force?: boolean) => Promise<LLMStatus>;
  publishVerified: (runtime: ReturnType<typeof getLlmRuntime>, status: LLMStatus) => void;
}

export const useLLMConnectionStore = create<LLMConnectionState>((set, get) => ({
  status: null,
  isLoading: false,
  lastChecked: null,
  error: null,
  cachedUrl: null,
  cachedProvider: null,
  cachedModel: null,
  inFlightPromise: null,
  inFlightKey: null,

  checkConnection: async (force = false) => {
    // Read current settings directly
    const settings = useSettingsStore.getState();
    const provider = settings.llmProvider;
    const url = settings.llmServerUrl;  // Single URL field for all providers
    const model = settings.llmModel;
    const runtime = getLlmRuntime(settings);
    const now = Date.now();

    const state = get();
    const requestKey = JSON.stringify([provider, url, model]);

    // Auto-invalidate cache if settings changed
    const cacheInvalid =
      state.cachedUrl !== url ||
      state.cachedProvider !== provider ||
      state.cachedModel !== model;

    // Return in-flight promise if a check is already running (deduplication)
    if (state.inFlightPromise && state.inFlightKey === requestKey) {
      return state.inFlightPromise;
    }

    // Return cached status if still valid (not forced, within TTL, same settings)
    if (!force && !cacheInvalid && state.status && state.lastChecked && (now - state.lastChecked) < CONNECTION_TTL) {
      return state.status;
    }

    // Start new check
    set({ isLoading: true, error: null });

    const promise = checkLLMStatus(url, provider, model ?? undefined)
      .then((status) => {
        // A previous server/model check may finish after its replacement.
        if (get().inFlightPromise !== promise) return status;
        const currentSettings = useSettingsStore.getState();
        if (!sameLlmRuntime(runtime, getLlmRuntime(currentSettings))) {
          set({ isLoading: false, inFlightPromise: null, inFlightKey: null });
          return status;
        }
        set({
          status,
          isLoading: false,
          lastChecked: Date.now(),
          cachedUrl: url,
          cachedProvider: provider,
          cachedModel: model,
          inFlightPromise: null,
          inFlightKey: null,
          error: status.connected ? null : 'LLM server not reachable',
        });

        // Refresh context length for the selected model
        if (status.connected && model) {
          const match = status.models.find(m => m.id === model);
          const capacity = match?.contextLength ?? null;
          if (capacity !== currentSettings.llmModelContextLength) {
            currentSettings.setModelContextLength(capacity, runtime);
          }
        }

        return status;
      });

    set({ inFlightPromise: promise, inFlightKey: requestKey });
    return promise;
  },

  publishVerified: (runtime, status) => {
    if (!sameLlmRuntime(runtime, getLlmRuntime(useSettingsStore.getState()))) return;
    set({
      status,
      isLoading: false,
      // Opening another panel or choosing a model from the same list does
      // not make that list newer. Only a fresh probe restarts its lifetime.
      lastChecked: get().status?.models === status.models ? get().lastChecked : Date.now(),
      error: status.connected ? null : 'LLM server not reachable',
      cachedUrl: runtime.baseUrl,
      cachedProvider: runtime.provider,
      cachedModel: runtime.model,
      inFlightPromise: null,
      inFlightKey: null,
    });
  },
}));

export function publishVerifiedConnection(runtime: ReturnType<typeof getLlmRuntime>, status: LLMStatus): void {
  useLLMConnectionStore.getState().publishVerified(runtime, status);
}

// Convenience hooks for common use cases

/**
 * Check connection status (uses cache + deduplication internally).
 * Automatically uses current settings from settingsStore.
 * Call this in useEffect on mount.
 * @param force - If true, bypass cache and fetch fresh
 */
export async function checkLLMConnection(force = false): Promise<LLMStatus> {
  return useLLMConnectionStore.getState().checkConnection(force);
}

/**
 * Subscribe to connection status changes.
 * Use in components that need real-time updates.
 */
export function subscribeToLLMConnection(
  callback: (status: LLMStatus | null, isLoading: boolean) => void
): () => void {
  return useLLMConnectionStore.subscribe((state) => {
    callback(state.status, state.isLoading);
  });
}
