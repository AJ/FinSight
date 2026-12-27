import { activateVerifiedServer } from '@/lib/llm/serverConnection';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { useLLMConnectionStore } from '@/lib/store/llmConnectionStore';
beforeEach(() => { useLLMConnectionStore.setState(useLLMConnectionStore.getInitialState(), true); useSettingsStore.setState({ llmProvider: 'lmstudio', llmServerUrl: 'http://localhost:1234', llmModel: null }); });
afterEach(() => vi.unstubAllGlobals());
it('starts a changed-server check immediately and ignores the older result after the new result arrives', async () => {
  let release: () => void = () => { throw new Error('Not held'); };
  const held = new Promise<void>(resolve => { release = resolve; });
  const urls: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input); urls.push(url);
    if (url.startsWith('http://localhost:1234')) { await held; return Response.json({}, { status: 503 }); }
    return Response.json(url.endsWith('/api/v1/models') ? { models: [] } : { data: [{ id: 'new-server-model' }] });
  });
  const older = useLLMConnectionStore.getState().checkConnection(true);
  useSettingsStore.getState().setLLMServerUrl('http://192.168.1.77:1234');
  const newer = useLLMConnectionStore.getState().checkConnection(true);
  const issuedNew = urls.some(url => url.startsWith('http://192.168.1.77:1234'));
  try {
    expect(issuedNew).toBe(true);
    await newer; // Keep the old response held until the replacement has published.
    expect(useLLMConnectionStore.getState().status?.connected).toBe(true);
  } finally { release(); await Promise.all([older, newer]); }
  expect(useLLMConnectionStore.getState()).toMatchObject({ cachedUrl: 'http://192.168.1.77:1234', status: { connected: true }, inFlightPromise: null });
});
it('activating a verified server revokes ownership of a pending result', async () => {
  let release: () => void = () => { throw new Error('Not held'); };
  const held = new Promise<void>(resolve => { release = resolve; });
  vi.stubGlobal('fetch', async () => { await held; return Response.json({}, { status: 503 }); });
  const pending = useLLMConnectionStore.getState().checkConnection(true);
  const server = { provider: 'lmstudio' as const, baseUrl: 'http://localhost:1235' };
  activateVerifiedServer(server, 'selected', { connected: true, selectedModel: 'selected', models: [{ id: 'selected' }] });
  release(); await pending;
  expect(useLLMConnectionStore.getState()).toMatchObject({ status: { connected: true, selectedModel: 'selected' }, cachedUrl: server.baseUrl, inFlightPromise: null, inFlightKey: null });
});
it('deduplicates identical concurrent checks rather than issuing another network request', async () => {
  let release: () => void = () => { throw new Error('Not held'); };
  const held = new Promise<void>(resolve => { release = resolve; }); const urls: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => { urls.push(String(input)); await held; return Response.json({}, { status: 503 }); });
  const one = useLLMConnectionStore.getState().checkConnection(true);
  const two = useLLMConnectionStore.getState().checkConnection(true);
  expect(urls).toHaveLength(1); release(); await Promise.all([one, two]);
  expect(useLLMConnectionStore.getState().inFlightPromise).toBeNull();
});

it('keeps the new server capacity when both servers expose the same model ID', async () => {
  useSettingsStore.setState({ llmModel: 'shared', llmModelContextLength: null });
  let releaseOld!: (response: Response) => void;
  const oldMetadata = new Promise<Response>(resolve => { releaseOld = resolve; });
  let markOldStarted!: () => void;
  const oldStarted = new Promise<void>(resolve => { markOldStarted = resolve; });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/v1/models') && url.startsWith('http://localhost:1234')) {
      markOldStarted();
      return oldMetadata;
    }
    if (url.endsWith('/api/v1/models') && url.startsWith('http://localhost:1235')) {
      return Response.json({ models: [{ key: 'shared', loaded_instances: [{ config: { context_length: 16384 } }] }] });
    }
    if (url.endsWith('/v1/models')) return Response.json({ data: [{ id: 'shared' }] });
    throw new Error(`Unexpected model endpoint: ${url}`);
  });
  const oldCheck = useLLMConnectionStore.getState().checkConnection(true);
  await oldStarted;
  useSettingsStore.getState().setLLMServerUrl('http://localhost:1235');
  const newCheck = useLLMConnectionStore.getState().checkConnection(true);
  try {
    await newCheck;
    expect(useLLMConnectionStore.getState().status?.models).toEqual([{ id: 'shared', contextLength: 16384 }]);
    expect(useSettingsStore.getState().llmModelContextLength).toBe(16384);
  } finally {
    releaseOld(Response.json({ models: [{ key: 'shared', loaded_instances: [{ config: { context_length: 4096 } }] }] }));
    await Promise.all([oldCheck, newCheck]);
  }
  expect(useLLMConnectionStore.getState().cachedUrl).toBe('http://localhost:1235');
  expect(useSettingsStore.getState().llmModelContextLength).toBe(16384);
});
