import { describe, it, expect, vi, beforeEach } from 'vitest';

import { useLLMConnectionStore, checkLLMConnection, subscribeToLLMConnection } from '@/lib/store/llmConnectionStore';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { getContextWindowInfo } from '@/lib/llm/contextWindow';

// Mock fetch — the only external boundary (LLM HTTP calls go through here)
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

// ── Helpers ────────────────────────────────────────────────────────────────────

function ollamaModelsResponse(models: Array<{ name: string }> = []) {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve({ models }),
  };
}

function ollamaConnectedSequence(models: Array<{ name: string }> = []) {
  mockFetch.mockResolvedValueOnce(ollamaModelsResponse(models));
}

// ── Setup ──────────────────────────────────────────────────────────────────────

beforeEach(() => {
  mockFetch.mockReset();
  localStorage.clear();

  useLLMConnectionStore.setState(useLLMConnectionStore.getInitialState(), true);
  useSettingsStore.setState({
    llmProvider: 'ollama',
    llmServerUrl: 'http://localhost:11434',
    llmModel: 'llama3',
  });

  // Default: connected Ollama server with no models
  ollamaConnectedSequence();
});

// ── Tests ──────────────────────────────────────────────────────────────────────

describe('useLLMConnectionStore', () => {
  it('checks connection and caches status', async () => {
    const status = await useLLMConnectionStore.getState().checkConnection();

    expect(status.connected).toBe(true);
    expect(useLLMConnectionStore.getState().status).not.toBeNull();
  });

  it('returns cached status within TTL', async () => {
    await useLLMConnectionStore.getState().checkConnection();
    await useLLMConnectionStore.getState().checkConnection();

    // One /api/tags call supplies both connection status and the model list.
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('invalidates cache on force', async () => {
    // beforeEach set up the first catalog; force causes one fresh catalog request.
    ollamaConnectedSequence();

    await useLLMConnectionStore.getState().checkConnection();
    await useLLMConnectionStore.getState().checkConnection(true);

    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent requests', async () => {
    const [s1, s2] = await Promise.all([
      useLLMConnectionStore.getState().checkConnection(),
      useLLMConnectionStore.getState().checkConnection(),
    ]);

    // The second check reuses the in-flight catalog request.
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(s1).toEqual(s2);
  });

  it('handles connection failure', async () => {
    mockFetch.mockReset();
    mockFetch.mockResolvedValue({ ok: false, status: 503 });

    const status = await useLLMConnectionStore.getState().checkConnection();

    expect(status.connected).toBe(false);
    expect(status.models).toEqual([]);
  });

  it('replaces a cached success when a forced refresh fails', async () => {
    expect((await checkLLMConnection()).connected).toBe(true);
    mockFetch.mockResolvedValue({ ok: false, status: 503 });
    expect((await checkLLMConnection(true)).connected).toBe(false);
    expect((await checkLLMConnection()).connected).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});

describe('checkLLMConnection convenience function', () => {
  it('delegates to store', async () => {
    const status = await checkLLMConnection();

    expect(status.connected).toBe(true);
  });
});

it('joins an in-progress refresh instead of returning the old cached success', async () => {
  await checkLLMConnection();
  let finish!: (value: Response) => void;
  mockFetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
  const forced = checkLLMConnection(true);
  const automatic = checkLLMConnection();
  finish(Response.json({}, { status: 503 }));
  for (const result of await Promise.all([forced, automatic])) expect(result.connected).toBe(false);
  expect(mockFetch).toHaveBeenCalledTimes(2);
});

describe('auto-invalidation on settings change', () => {
  it('re-checks when URL changes', async () => {
    await useLLMConnectionStore.getState().checkConnection();
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Change URL → cache invalid → next check hits fetch again
    useSettingsStore.setState({ llmServerUrl: 'http://localhost:9999' });
    ollamaConnectedSequence();
    await useLLMConnectionStore.getState().checkConnection();

    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});

describe('subscribeToLLMConnection', () => {
  it('calls callback on state changes', async () => {
    const callback = vi.fn();
    const unsubscribe = subscribeToLLMConnection(callback);

    await useLLMConnectionStore.getState().checkConnection();

    expect(callback).toHaveBeenCalled();
    unsubscribe();
  });
});

// NOTE: checkLLMStatus never rejects — both adapters (Ollama, OpenAI) wrap their entire
// checkStatus body in bare try/catch returning { connected: false } on any error. The client
// layer adds only try/finally. So no .catch() handler is needed on the store's promise chain.

describe('model context-length refresh', () => {
  it.each([16384, undefined])('ignores late metadata from the old server and resolves the new server capacity (%s)', async capacity => {
    useSettingsStore.setState({ llmModelContextLength: null });
    let releaseOldServer!: (response: Response) => void;
    const oldResponse = new Promise<Response>(resolve => { releaseOldServer = resolve; });
    mockFetch.mockReset();
    mockFetch.mockImplementation(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/api/tags') return Response.json({ models: [{ name: 'llama3' }] });
      if (url.pathname === '/api/show' && url.port === '11434') return oldResponse;
      if (url.pathname === '/api/show' && url.port === '11435') {
        return Response.json({ parameters: capacity ? `num_ctx ${capacity}` : '', model_info: {} });
      }
      throw new Error('Unexpected URL: ' + input);
    });

    const pending = checkLLMConnection();
    await vi.waitFor(() => expect(mockFetch.mock.calls.some(([url]) => String(url).endsWith('/api/show'))).toBe(true));
    useSettingsStore.getState().setLLMServerUrl('http://localhost:11435');
    releaseOldServer(Response.json({ parameters: 'num_ctx 4096', model_info: {} }));
    await pending;
    expect(useSettingsStore.getState().llmModelContextLength).toBeNull();
    expect(useLLMConnectionStore.getState().isLoading).toBe(false);
    await expect(getContextWindowInfo()).resolves.toMatchObject({ contextLength: capacity, source: 'listModels_fallback' });
  });

  it('calls setModelContextLength when connected and model has contextLength', async () => {
    useSettingsStore.setState({ llmModel: 'llama3' });

    // Ollama checkStatus: /api/tags supplies the catalog; /api/show enriches the selected model.
    mockFetch.mockReset();
    mockFetch
      .mockResolvedValueOnce({ // /api/tags
        ok: true,
        status: 200,
        json: () => Promise.resolve({ models: [{ name: 'llama3' }] }),
      })
      .mockResolvedValueOnce({ // /api/show for context length enrichment
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          parameters: 'num_ctx 4096',
          model_info: {},
        }),
      });

    await useLLMConnectionStore.getState().checkConnection();

    // setModelContextLength should have been called with 4096
    const settings = useSettingsStore.getState();
    expect(settings.llmModelContextLength).toBe(4096);
  });
});

describe('provider change auto-invalidation', () => {
  it('re-checks when provider changes', async () => {
    // Use a fresh mock to avoid cross-test interference
    mockFetch.mockReset();
    ollamaConnectedSequence();

    await useLLMConnectionStore.getState().checkConnection();
    const callsAfterFirst = mockFetch.mock.calls.length;

    // Switch to LM Studio — should invalidate cache
    useSettingsStore.setState({ llmProvider: 'lmstudio', llmServerUrl: 'http://localhost:1234' });

    // Set up LM Studio response sequence
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ data: [] }),
    });

    await useLLMConnectionStore.getState().checkConnection();

    // The new provider must issue its own discovery requests.
    const callsAfterSecond = mockFetch.mock.calls.length;
    expect(callsAfterSecond).toBeGreaterThan(callsAfterFirst);
  });
});

describe('model change auto-invalidation', () => {
  it('re-checks when model changes', async () => {
    await useLLMConnectionStore.getState().checkConnection();
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Change model → cache invalid → next check hits fetch again
    useSettingsStore.setState({ llmModel: 'qwen2.5' });
    ollamaConnectedSequence();
    await useLLMConnectionStore.getState().checkConnection();

    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});

describe('isLoading state', () => {
  it('is true during check and false after completion', async () => {
    // Use a promise we can control to observe isLoading mid-flight
    let resolveCheck: () => void;
    const pendingCheck = new Promise<void>((resolve) => { resolveCheck = resolve; });

    mockFetch.mockReset();
    mockFetch.mockImplementation(() => pendingCheck.then(() => ({ ok: true, status: 200 })));

    const checkPromise = useLLMConnectionStore.getState().checkConnection();

    // isLoading should be true right after initiating
    expect(useLLMConnectionStore.getState().isLoading).toBe(true);

    // Resolve the fetch
    resolveCheck!();
    await checkPromise;

    expect(useLLMConnectionStore.getState().isLoading).toBe(false);
  });
});

describe('error state for disconnected but successful response', () => {
  it('sets error when adapter returns connected: false', async () => {
    mockFetch.mockReset();
    // The catalog endpoint returns non-OK.
    mockFetch.mockResolvedValueOnce({ ok: false, status: 503 });

    const status = await useLLMConnectionStore.getState().checkConnection();

    expect(status.connected).toBe(false);
    expect(useLLMConnectionStore.getState().error).toBe('LLM server not reachable');
  });
});
