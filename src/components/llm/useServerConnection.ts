'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { PROVIDERS, type LLMProvider, type ModelInfo, type StatusResult } from '@/lib/llm/types';
import { getLlmRuntime, sameLlmRuntime, useSettingsStore } from '@/lib/store/settingsStore';
import { activateVerifiedServer, needsRemoteConfirmation, prepareServerConnection, probeServerConnection, rememberRemoteServer, type PreparedServer } from '@/lib/llm/serverConnection';
import { checkLLMConnection } from '@/lib/store/llmConnectionStore';

type ConnectionState = 'idle' | 'connecting' | 'connected' | 'failed';

export function useServerConnection(options: {
  initialProvider: LLMProvider | null;
  initialUrl: string;
  commitOnConnect: boolean;
  initialState?: ConnectionState | 'disconnected';
  initialModels?: ModelInfo[];
  initialError?: string | null;
}) {
  const [provider, setProviderValue] = useState<LLMProvider | null>(options.initialProvider);
  const [url, setUrlValue] = useState(options.initialUrl);
  const [state, setState] = useState<ConnectionState>(options.initialState === 'disconnected' ? 'idle' : options.initialState ?? 'idle');
  const [error, setError] = useState<string | null>(options.initialError ?? null);
  const [models, setModels] = useState<ModelInfo[]>(options.initialModels ?? []);
  const [catalog, setCatalog] = useState<{ provider: LLMProvider; baseUrl: string; models: ModelInfo[] } | null>(null);
  const [pendingServer, setPendingServer] = useState<PreparedServer | null>(null);
  const [rememberRemote, setRememberRemote] = useState(false);
  const run = useRef(0);

  const invalidate = useCallback(() => {
    run.current++;
    setState('idle');
    setError(null);
    setModels([]);
    setCatalog(null);
    setPendingServer(null);
  }, []);

  useEffect(() => () => { run.current++; }, []);

  const setProvider = useCallback((value: LLMProvider) => {
    invalidate();
    setProviderValue(value);
    setUrlValue(PROVIDERS[value].defaultUrl);
  }, [invalidate]);

  const setUrl = useCallback((value: string) => {
    invalidate();
    setUrlValue(value);
  }, [invalidate]);

  const runProbe = useCallback(async (server: PreparedServer, savedCheck = false) => {
    const request = ++run.current;
    setState('connecting');
    setError(null);
    const saved = getLlmRuntime(useSettingsStore.getState());
    const preferredModel = saved.provider === server.provider ? saved.model : null;
    const probeModel = saved.provider === server.provider && saved.baseUrl === server.baseUrl
      ? saved.model ?? undefined : undefined;
    try {
      // The sidebar also checks the saved runtime on mount. Reuse that cached or
      // in-flight check; an entered candidate still gets its own isolated probe.
      const result: StatusResult = await (savedCheck ? checkLLMConnection() : probeServerConnection(server, probeModel));
      if (run.current !== request || (options.commitOnConnect && !sameLlmRuntime(saved, getLlmRuntime(useSettingsStore.getState())))) return null;
      if (!result.connected) {
        setState('failed');
        setError(`Cannot reach ${PROVIDERS[server.provider].name}. Check the server URL and that it is running.`);
        return result;
      }
      setModels(result.models);
      setCatalog({ provider: server.provider, baseUrl: server.baseUrl, models: result.models });
      if (result.models.length === 0) {
        setState('failed');
        if (result.embeddingsOnly) {
          setError(`Connected to ${PROVIDERS[server.provider].name}, but no language models are available. Load a language model to continue.`);
        } else {
          setError(`Connected to ${PROVIDERS[server.provider].name}, but no models are available. Load a model and try again.`);
        }
        return result;
      }
      setState('connected');
      if (options.commitOnConnect) {
        const selected = result.models.find(item => item.id === preferredModel) ?? result.models[0];
        activateVerifiedServer(server, selected.id, result);
      }
      return result;
    } catch (cause) {
      if (run.current !== request || (options.commitOnConnect && !sameLlmRuntime(saved, getLlmRuntime(useSettingsStore.getState())))) return null;
      setState('failed');
      setError(cause instanceof Error ? cause.message : 'Connection failed. Check the server and try again.');
      return null;
    }
  }, [options.commitOnConnect]);

  const connectCandidate = useCallback(async (candidateProvider: LLMProvider | null, candidateUrl: string, auto: boolean) => {
    if (!candidateProvider) {
      setError('Select an AI provider first.');
      setState('failed');
      return null;
    }
    const prepared = prepareServerConnection(candidateProvider, candidateUrl);
    if (!prepared.ok) {
      setError(prepared.error);
      setState('failed');
      return null;
    }
    if (needsRemoteConfirmation(prepared.server)) {
      if (!auto) setPendingServer(prepared.server);
      return null;
    }
    const saved = getLlmRuntime(useSettingsStore.getState());
    const isSavedRuntime = auto && options.commitOnConnect && saved.provider === prepared.server.provider
      && saved.baseUrl === prepared.server.baseUrl;
    return runProbe(prepared.server, isSavedRuntime);
  }, [options.commitOnConnect, runProbe]);

  const connect = useCallback((auto = false) => connectCandidate(provider, url, auto), [connectCandidate, provider, url]);
  const connectSaved = useCallback(() => {
    const saved = getLlmRuntime(useSettingsStore.getState());
    setProviderValue(saved.provider);
    setUrlValue(saved.baseUrl);
    return connectCandidate(saved.provider, saved.baseUrl, true);
  }, [connectCandidate]);

  const confirmRemote = useCallback(() => {
    const server = pendingServer;
    setPendingServer(null);
    if (!server) return;
    if (rememberRemote) rememberRemoteServer(server);
    setRememberRemote(false);
    void runProbe(server);
  }, [pendingServer, rememberRemote, runProbe]);

  const cancelRemote = useCallback(() => {
    setPendingServer(null);
    setRememberRemote(false);
    setState('idle');
  }, []);

  return {
    provider, url, state, error, models, catalog, pendingServer, rememberRemote,
    isConnecting: state === 'connecting', setProvider, setUrl, connect, connectSaved, invalidate,
    confirmRemote, cancelRemote, setRememberRemote,
  };
}
