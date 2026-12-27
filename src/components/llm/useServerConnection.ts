'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { PROVIDERS, type LLMProvider, type ModelInfo, type StatusResult } from '@/lib/llm/types';
import { getLlmRuntime, normalizeLlmBaseUrl, sameLlmRuntime, useSettingsStore } from '@/lib/store/settingsStore';
import { activateVerifiedServer, needsRemoteConfirmation, prepareServerConnection, probeServerConnection, rememberRemoteServer, type PreparedServer } from '@/lib/llm/serverConnection';
import { checkLLMConnection, useLLMConnectionStore } from '@/lib/store/llmConnectionStore';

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
  const [unreachable, setUnreachable] = useState(false);
  const [error, setError] = useState<string | null>(options.initialError ?? null);
  const [models, setModels] = useState<ModelInfo[]>(options.initialModels ?? []);
  const [catalog, setCatalog] = useState<{ provider: LLMProvider; baseUrl: string; models: ModelInfo[] } | null>(null);
  const [pendingServer, setPendingServer] = useState<PreparedServer | null>(null);
  const [rememberRemote, setRememberRemote] = useState(false);
  const run = useRef(0);

  const editing = useRef(false);

  const showResult = useCallback((server: PreparedServer, result: StatusResult) => {
    setUnreachable(!result.connected);
    const usable = result.connected && result.models.length > 0;
    setModels(usable ? result.models : []);
    setCatalog(usable ? { provider: server.provider, baseUrl: server.baseUrl, models: result.models } : null);
    setState(usable ? 'connected' : 'failed');
    setError(!result.connected
      ? `Cannot reach ${PROVIDERS[server.provider].name}. Check the server URL and that it is running.`
      : usable ? null : result.embeddingsOnly
        ? `Connected to ${PROVIDERS[server.provider].name}, but no language models are available. Load a language model to continue.`
        : `Connected to ${PROVIDERS[server.provider].name}, but no models are available. Load a model and try again.`);
  }, []);

  // Settings can remain mounted behind Upload. Follow a verified change without
  // issuing another request or overwriting an address still being edited.
  useEffect(() => {
    if (!options.commitOnConnect) return;
    let current = getLlmRuntime(useSettingsStore.getState());
    return useLLMConnectionStore.subscribe((next, previous) => {
      const saved = getLlmRuntime(useSettingsStore.getState());
      const changed = !sameLlmRuntime(saved, current);
      current = saved;
      if (editing.current || !next.status || next.isLoading || next.status === previous.status) return;
      if (next.cachedProvider !== saved.provider || next.cachedUrl !== saved.baseUrl || next.cachedModel !== saved.model) return;
      const prepared = prepareServerConnection(saved.provider, saved.baseUrl);
      if (!prepared.ok || needsRemoteConfirmation(prepared.server)) return;
      if (changed) {
        run.current++;
        setProviderValue(saved.provider);
        setUrlValue(saved.baseUrl);
        setPendingServer(null);
      }
      showResult(prepared.server, next.status);
    });
  }, [options.commitOnConnect, showResult]);

  const invalidate = useCallback(() => {
    editing.current = true;
    setRememberRemote(false);
    run.current++;
    setState('idle');
    setUnreachable(false);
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

  const runProbe = useCallback(async (server: PreparedServer, auto = false) => {
    const request = ++run.current;
    setState('connecting');
    setModels([]);
    setCatalog(null);
    setUnreachable(false);
    setError(null);
    const saved = getLlmRuntime(useSettingsStore.getState());
    const preferredModel = saved.provider === server.provider ? saved.model : null;
    const sameServer = saved.provider === server.provider
      && normalizeLlmBaseUrl(saved.baseUrl) === server.baseUrl;
    const active = options.commitOnConnect && sameServer;
    if (active) editing.current = false;
    try {
      // Manual checks must supersede cached evidence, including on failure.
      const result = await (active ? checkLLMConnection(!auto) : probeServerConnection(server, sameServer ? saved.model ?? undefined : undefined));
      if (run.current !== request) return null;
      if (options.commitOnConnect && !sameLlmRuntime(saved, getLlmRuntime(useSettingsStore.getState()))) {
        setState('idle');
        return null;
      }
      if (active && useLLMConnectionStore.getState().status?.models !== result.models) {
        // Another selection already published a newer list for the same address.
        return null;
      }
      if (options.commitOnConnect && result.connected && result.models.length) {
        const selected = result.models.find(item => item.id === preferredModel) ?? result.models[0];
        activateVerifiedServer(server, selected.id, result);
        editing.current = false;
        setUrlValue(server.baseUrl);
      }
      showResult(server, result);
      return result;
    } catch (cause) {
      if (run.current !== request) return null;
      setModels([]);
      setCatalog(null);
      setState('failed');
      setError(cause instanceof Error ? cause.message : 'Connection failed. Check the server and try again.');
      return null;
    }
  }, [options.commitOnConnect, showResult]);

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
    return runProbe(prepared.server, auto);
  }, [runProbe]);

  const connect = useCallback((auto = false) => connectCandidate(provider, url, auto), [connectCandidate, provider, url]);
  const connectSaved = useCallback(() => {
    invalidate();
    editing.current = false;
    const saved = getLlmRuntime(useSettingsStore.getState());
    setProviderValue(saved.provider);
    setUrlValue(saved.baseUrl);
    return connectCandidate(saved.provider, saved.baseUrl, true);
  }, [connectCandidate, invalidate]);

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
    provider, url, state, error, models, catalog: catalog && { ...catalog, onError: setError }, pendingServer, rememberRemote,
    unreachable, isConnecting: state === 'connecting', setProvider, setUrl, connect, connectSaved,
    confirmRemote, cancelRemote, setRememberRemote,
  };
}
