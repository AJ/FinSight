import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  getContextWindowInfo,
  calculateMaxOutputTokens,
  calculateMaxInputTokens,
  calculateMaxItems,
  estimateRequestBudget,
  overflowKind,
  MIN_VIABLE_CONTEXT_TOKENS,
  estimateTokens,
  CHARS_PER_TOKEN,
} from '@/lib/llm/contextWindow';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { setTestContext } from '../helpers/modelTransport';

const fetchBoundary = vi.fn<typeof fetch>();

describe('getContextWindowInfo', () => {
  beforeEach(() => {
    setTestContext({ provider: 'ollama', modelId: 'llama3' });
    fetchBoundary.mockReset();
    vi.stubGlobal('fetch', fetchBoundary);
  });
  afterEach(() => vi.unstubAllGlobals());

  function ollamaDiscovery(names: string[], contextLength?: number) {
    fetchBoundary.mockImplementation(async (input, options) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/tags' && !options?.method) return Response.json({ models: names.map(name => ({ name })) });
      if (url.pathname !== '/api/show' || options?.method !== 'POST') throw new Error('Unexpected model discovery request');
      expect(JSON.parse(String(options.body))).toEqual({ name: 'llama3' });
      return Response.json({ model_info: contextLength === undefined ? {} : { 'llama.context_length': contextLength } });
    });
  }

  it.each([0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1])('treats invalid discovered capacity %s as unknown', async capacity => {
    ollamaDiscovery(['llama3'], capacity);
    expect((await getContextWindowInfo()).contextLength).toBeUndefined();
    expect(fetchBoundary).toHaveBeenCalledTimes(2);
  });

  it('returns the cached capacity without contacting the provider', async () => {
    setTestContext({ provider: 'lmstudio', modelId: 'llama3', contextLength: 16244 });
    await expect(getContextWindowInfo()).resolves.toEqual({
      contextLength: 16244, source: 'settings_cache', provider: 'lmstudio', modelId: 'llama3',
    });
    expect(fetchBoundary).not.toHaveBeenCalled();
  });

  it.each([null, 0])('discovers the selected model from Ollama when cache is %s and does not write the cache', async cached => {
    useSettingsStore.setState({ llmModelContextLength: cached });
    ollamaDiscovery(['other-model', 'llama3'], 8192);
    await expect(getContextWindowInfo()).resolves.toEqual({
      contextLength: 8192, source: 'listModels_fallback', provider: 'ollama', modelId: 'llama3',
    });
    expect(fetchBoundary.mock.calls.map(([url]) => String(url))).toEqual([
      'http://localhost:11434/api/tags', 'http://localhost:11434/api/show',
    ]);
    expect(useSettingsStore.getState().llmModelContextLength).toBe(cached);
  });

  it('does not use another model’s context or ask for details about a missing model', async () => {
    ollamaDiscovery(['other-model'], 4096);
    await expect(getContextWindowInfo()).resolves.toMatchObject({ contextLength: undefined, modelId: 'llama3' });
    expect(fetchBoundary).toHaveBeenCalledTimes(1);
  });

  it('returns unknown capacity when no model is configured or listed', async () => {
    setTestContext({ provider: 'ollama', modelId: null });
    ollamaDiscovery([]);
    await expect(getContextWindowInfo()).resolves.toMatchObject({ contextLength: undefined, source: 'listModels_fallback' });
  });

  it('returns unknown capacity when the provider supplies no context field', async () => {
    ollamaDiscovery(['llama3']);
    await expect(getContextWindowInfo()).resolves.toMatchObject({ contextLength: undefined, source: 'listModels_fallback' });
  });

  it('returns unknown capacity on a connection failure', async () => {
    fetchBoundary.mockRejectedValue(new TypeError('ECONNREFUSED'));
    await expect(getContextWindowInfo()).resolves.toMatchObject({ contextLength: undefined, source: 'listModels_fallback' });
    expect(fetchBoundary).toHaveBeenCalledTimes(1);
  });

  it('uses a supplied runtime and ignores the cached capacity of a different provider', async () => {
    setTestContext({ provider: 'ollama', modelId: 'llama3', contextLength: 8192 });
    fetchBoundary.mockResolvedValue(Response.json({ models: [{
      key: 'llama3', loaded_instances: [{ config: { context_length: 16244 } }],
    }] }));
    await expect(getContextWindowInfo({ provider: 'lmstudio', baseUrl: 'http://custom:1234', model: 'llama3' }))
      .resolves.toMatchObject({ contextLength: 16244, source: 'listModels_fallback' });
    expect(fetchBoundary.mock.calls.map(([url]) => String(url))).toEqual(['http://custom:1234/api/v1/models']);
    expect(useSettingsStore.getState().llmModelContextLength).toBe(8192);
  });

  it('re-reads the real store on each call', async () => {
    setTestContext({ contextLength: 8192 });
    expect((await getContextWindowInfo()).contextLength).toBe(8192);
    useSettingsStore.setState({ llmModelContextLength: 16244 });
    expect((await getContextWindowInfo()).contextLength).toBe(16244);
    expect(fetchBoundary).not.toHaveBeenCalled();
  });
});

describe('calculateMaxOutputTokens', () => {
  it('returns undefined when contextWindowTokens is undefined', () => {
    expect(calculateMaxOutputTokens(undefined, 'test prompt')).toBeUndefined();
  });

  it('returns available room after buffered input, without reducing the generation cap again', () => {
    const stagePrompt = 'a'.repeat(1000);
    const result = calculateMaxOutputTokens(16000, stagePrompt);
    expect(result).toBe(16000 - Math.ceil(1000 / 2.3 * 1.10));
  });

  it('returns 0 (overflow) when the full input meets the window', () => {
    // Full-input semantics (no internal SYSTEM_PROMPT_TOKENS): 1500 chars ≈ 653 tokens,
    // ×1.10 ≈ 718 ≥ 500 window → overflow sentinel 0.
    expect(calculateMaxOutputTokens(500, 'a'.repeat(1500))).toBe(0);
  });

  it('returns a small positive budget for a tight-but-non-overflowing window (no floor)', () => {
    // No MIN_OUTPUT_TOKENS floor. Under ratio buffers a tight window yields a small but
    // positive output room — the buffer is a fraction of the room, so it cannot zero it out.
    const stagePrompt = 'a'.repeat(1000);
    const result = calculateMaxOutputTokens(1100, stagePrompt);
    expect(result).toBeGreaterThan(0);
    expect(result).toBeLessThan(700);
  });

  it('accounts for longer prompts by reducing available output tokens', () => {
    const shortPrompt = 'short';
    const longPrompt = 'a'.repeat(10000);
    const resultShort = calculateMaxOutputTokens(16000, shortPrompt);
    const resultLong = calculateMaxOutputTokens(16000, longPrompt);
    expect(resultShort!).toBeGreaterThan(resultLong!);
  });

  it('additional context becomes available generation room for the same input', () => {
    const prompt = 'a'.repeat(1000);
    const outSmall = calculateMaxOutputTokens(8000, prompt)!;
    const outLarge = calculateMaxOutputTokens(16000, prompt)!;
    expect(outLarge - outSmall).toBe(8000);
  });

  it('never returns a negative number (the output buffer is a fraction of the room)', () => {
    expect(calculateMaxOutputTokens(800, 'a'.repeat(1000))).toBeGreaterThanOrEqual(0);
  });
});

describe('calculateMaxInputTokens (non-linear regime: cap output, size variable input)', () => {
  it('returns undefined when contextWindow is undefined', () => {
    expect(calculateMaxInputTokens(undefined, 'fixed', 800)).toBeUndefined();
  });

  it('returns input room = window − fixed − outputCap (buffered)', () => {
    // fixed '', cap 800, window 8192 → room for variable input, strictly less than 8192 − 800.
    const room = calculateMaxInputTokens(8192, '', 800)!;
    expect(room).toBeGreaterThan(0);
    expect(room).toBeLessThan(8192 - 800);
  });

  it('larger output cap leaves less input room', () => {
    expect(calculateMaxInputTokens(8192, '', 2000)!).toBeLessThan(calculateMaxInputTokens(8192, '', 800)!);
  });

  it('returns 0 when fixed + outputCap already fills the window', () => {
    // 1500 chars ≈ 653 tokens fixed, ×1.10 ≈ 718; + cap 100 ×1.10 = 110 → 828 ≥ 500 → 0.
    expect(calculateMaxInputTokens(500, 'a'.repeat(1500), 100)).toBe(0);
  });

  it('accounts for fixed input size (more fixed text → less variable room)', () => {
    expect(calculateMaxInputTokens(8192, 'a'.repeat(5000), 800)!)
      .toBeLessThan(calculateMaxInputTokens(8192, '', 800)!);
  });
});

describe('calculateMaxItems (linear-coupled regime: per-item a,b joint solve)', () => {
  it('returns undefined when contextWindow is undefined', () => {
    expect(calculateMaxItems(undefined, 'fixed', 60, 15)).toBeUndefined();
  });

  it('returns roughly floor((window − fixed) / (a + b))', () => {
    // window 8192, fixed '', a=60, b=15. Per-item cost is buffer-inflated to
    // (60+15)×1.1 ≈ 82.5 → ~99 items.
    const n = calculateMaxItems(8192, '', 60, 15)!;
    expect(n).toBeGreaterThan(90);
    expect(n).toBeLessThan(110);
  });

  it('larger per-item cost → fewer items', () => {
    expect(calculateMaxItems(8192, '', 60, 15)!).toBeGreaterThan(calculateMaxItems(8192, '', 120, 30)!);
  });

  it('fixed overhead reduces the item count', () => {
    expect(calculateMaxItems(8192, 'a'.repeat(5000), 60, 15)!)
      .toBeLessThan(calculateMaxItems(8192, '', 60, 15)!);
  });

  it('returns 0 when per-item cost is non-positive', () => {
    expect(calculateMaxItems(8192, '', 0, 0)).toBe(0);
  });
});

describe('overflowKind (preflight overflow classification)', () => {
  it('returns model-too-small when the window is below the viable minimum', () => {
    expect(overflowKind(MIN_VIABLE_CONTEXT_TOKENS - 1)).toBe('model-too-small');
  });

  it('returns input-too-large when the window is at/above the viable minimum', () => {
    expect(overflowKind(MIN_VIABLE_CONTEXT_TOKENS)).toBe('input-too-large');
    expect(overflowKind(8192)).toBe('input-too-large');
  });
});

// Cross-cutting: the three budget functions must stay stable and sane across the full range
// of context sizes a local model might report — from small (512–4096) to very large
// (128k–1M). No NaN, no false overflow on large windows, and behavior is monotonic.
describe('budget stability across context sizes', () => {
  const smallWindows = [512, 1024, 2048, 4096];
  const largeWindows = [131072, 262144, 1048576];

  it('calculateMaxOutputTokens: never NaN, never negative, grows with the window', () => {
    const out = [...smallWindows, ...largeWindows].map((w) => calculateMaxOutputTokens(w, 'a'.repeat(1000))!);
    for (const o of out) {
      expect(Number.isFinite(o)).toBe(true);
      expect(o).toBeGreaterThanOrEqual(0);
    }
    // Monotonic non-decreasing across the combined small→large range.
    for (let i = 1; i < out.length; i++) {
      expect(out[i]).toBeGreaterThanOrEqual(out[i - 1]);
    }
  });

  it('calculateMaxInputTokens: finite, non-negative, grows with the window', () => {
    const room = [...smallWindows, ...largeWindows].map((w) => calculateMaxInputTokens(w, 'fixed', 800)!);
    for (const r of room) {
      expect(Number.isFinite(r)).toBe(true);
      expect(r).toBeGreaterThanOrEqual(0);
    }
    for (let i = 1; i < room.length; i++) {
      expect(room[i]).toBeGreaterThanOrEqual(room[i - 1]);
    }
  });

  it('calculateMaxItems: finite, non-negative, grows with the window (capped by per-item math)', () => {
    const n = [...smallWindows, ...largeWindows].map((w) => calculateMaxItems(w, '', 60, 15)!);
    for (const count of n) {
      expect(Number.isFinite(count)).toBe(true);
      expect(count).toBeGreaterThanOrEqual(0);
    }
    for (let i = 1; i < n.length; i++) {
      expect(n[i]).toBeGreaterThanOrEqual(n[i - 1]);
    }
  });
});

describe('complete request admission', () => {
  // 13,800 characters at 2.3 chars/token plus 10% need 6,600 tokens.
  // One estimated 8,000-token response plus 15% needs another 9,200.
  it.each([15799, 15800, 15801])('checks both message roles and response at %i tokens', contextLimit => {
    const result = estimateRequestBudget({
      contextLimit, messages: [{ role: 'system', content: 's'.repeat(2300) }, { role: 'user', content: 'u'.repeat(11500) }],
      output: { kind: 'records', records: 1, sourceCharacters: 11500, recordCharacters: 18400, envelopeCharacters: 0 },
    });
    expect(result.inputReserve).toBe(6600);
    expect(result.outputReserve).toBe(9200);
    expect(result.status).toBe(contextLimit < 15800 ? 'does-not-fit' : 'fits');
  });
});

describe('shared token estimation', () => {
  it('exports CHARS_PER_TOKEN = 2.3', () => {
    expect(CHARS_PER_TOKEN).toBe(2.3);
  });

  it('estimateTokens uses the CHARS_PER_TOKEN ratio (not /4)', () => {
    // 23 chars / 2.3 = 10 tokens exactly
    expect(estimateTokens('a'.repeat(23))).toBe(10);
    // 8 chars / 2.3 = 3.48 → ceil → 4 (would be 2 under /4)
    expect(estimateTokens('abcdefgh')).toBe(4);
    expect(estimateTokens('')).toBe(0);
  });
});
