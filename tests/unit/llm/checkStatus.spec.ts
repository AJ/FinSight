import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { checkLLMStatus } from '@/lib/llm/checkStatus';
import { useSettingsStore } from '@/lib/store/settingsStore';

// Mock fetch — the only external boundary (LLM HTTP calls go through here)
const mockFetch = vi.fn();
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

// ── Helpers ────────────────────────────────────────────────────────────────────

function ollamaConnectedSequence(models: Array<{ name: string }> = []) {
  // The catalog reply supplies both connectivity and model names.
  const tags = { ok: true, status: 200, json: () => Promise.resolve({ models }) };
  mockFetch.mockResolvedValueOnce(tags).mockResolvedValueOnce(new Response(null, { status: 404 }));
}

function lmstudioConnectedSequence(models: Array<{ id: string }> = []) {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ data: models }),
  }).mockResolvedValueOnce(new Response(null, { status: 404 })); // native details unavailable
}

// ── Setup ──────────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.stubGlobal('fetch', mockFetch);
  mockFetch.mockReset();
  localStorage.clear();
  useSettingsStore.setState({
    llmProvider: 'ollama',
    llmServerUrl: 'http://localhost:11434',
    llmModel: 'llama3',
  });
});

// ── Tests ──────────────────────────────────────────────────────────────────────

describe('checkLLMStatus', () => {
  it('uses store URL and provider when no args given', async () => {
    ollamaConnectedSequence([{ name: 'llama3' }]);

    const result = await checkLLMStatus();

    const settings = useSettingsStore.getState();
    // checkStatus hits /api/tags (semantic endpoint) on the store's server URL.
    expect(mockFetch).toHaveBeenCalledWith(
      `${settings.llmServerUrl}/api/tags`,
      expect.objectContaining({ cache: 'no-store' }),
    );
    expect(result.connected).toBe(true);
  });

  it('uses provided URL over store URL', async () => {
    ollamaConnectedSequence();

    await checkLLMStatus('http://custom:9999', 'ollama');

    // checkStatus hits /api/tags on the provided URL.
    expect(mockFetch).toHaveBeenCalledWith(
      'http://custom:9999/api/tags',
      expect.objectContaining({ cache: 'no-store' }),
    );
  });

  it('uses provided provider over store provider', async () => {
    lmstudioConnectedSequence();

    await checkLLMStatus('http://localhost:1234', 'lmstudio');

    // LM Studio adapter calls /v1/models
    expect(mockFetch).toHaveBeenCalledWith(
      'http://localhost:1234/v1/models',
      expect.objectContaining({ cache: 'no-store' }),
    );
  });

  it('delegates to correct client for ollama', async () => {
    ollamaConnectedSequence([{ name: 'qwen2.5' }]);

    const result = await checkLLMStatus('http://localhost:11434', 'ollama');

    expect(result.connected).toBe(true);
    expect(result.models.some((m) => m.id === 'qwen2.5')).toBe(true);
  });

  it('returns disconnected status when server is unreachable', async () => {
    mockFetch.mockReset();
    mockFetch.mockResolvedValue({ ok: false, status: 503 });

    const result = await checkLLMStatus('http://localhost:11434', 'ollama');

    expect(result.connected).toBe(false);
    expect(result.models).toEqual([]);
    expect(result.selectedModel).toBeNull();
  });

  it('returns disconnected status on network error (fetch rejects)', async () => {
    // The adapter catches fetch rejections and returns { connected: false }
    mockFetch.mockReset();
    mockFetch.mockRejectedValue(new TypeError('Failed to fetch'));

    const result = await checkLLMStatus('http://localhost:11434', 'ollama');

    expect(result.connected).toBe(false);
    expect(result.models).toEqual([]);
    expect(result.selectedModel).toBeNull();
  });
});

describe.each(['lmstudio','ollama'] as const)('%s discovery timeout', provider => {
  it.each([true, false])('retains a model list only if already received (%s)', async received => {
    vi.useFakeTimers();
    if (received) mockFetch.mockResolvedValueOnce(Response.json(provider === 'lmstudio'
      ? { data: [{ id: 'alpha' }] } : { models: [{ name: 'alpha' }] }));
    mockFetch.mockImplementationOnce((_url, { signal }: { signal: AbortSignal }) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))));
    const pending = checkLLMStatus('http://localhost:1234', provider, 'alpha');
    await vi.advanceTimersByTimeAsync(5001);
    expect(await pending).toEqual({ connected: received, models: received ? [{ id: 'alpha' }] : [],
      selectedModel: received ? 'alpha' : null });
    expect(mockFetch).toHaveBeenCalledTimes(received ? 2 : 1);
  });
});

it.each([true, false])('keeps the native embedding exclusion even with other candidates (%s)', async mixed => {
  const models = [{ key: 'vectors', type: 'embedding' },
    ...(mixed ? [{ key: 'generic' }, { key: 'chat', type: 'llm' }] : [])];
  mockFetch.mockResolvedValueOnce(Response.json({ data: models.map(m => ({ id: m.key })) }))
    .mockResolvedValueOnce(Response.json({ models }));
  const result = await checkLLMStatus('http://localhost:1234', 'lmstudio');
  expect(result.connected).toBe(true);
  expect(result.models.map(m => m.id)).toEqual(mixed ? ['generic', 'chat'] : []);
  expect(result.selectedModel).toBe(mixed ? 'generic' : null);
});
