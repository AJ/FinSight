import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  deriveRatios,
  ensureModelCalibrated,
  CALIBRATION_SAMPLE,
  runCalibrationProbe,
} from '@/lib/llm/calibrationProbe';
import { useSettingsStore, calibrationKey } from '@/lib/store/settingsStore';
import type { LLMRuntimeConfig } from '@/lib/llm/types';
import { EXTRACTION_SYSTEM_PROMPT } from '@/lib/llm/prompts';
import { CC_TRANSACTIONS_SCHEMA } from '@/lib/parsers/prompts';

// runCalibrationProbe reaches the transport via getClient; stub the client so the probe can be
// observed and controlled without a live model. deriveRatios (tested first) is pure and never
// touches the client, so this mock is inert for those cases. vi.hoisted lets the factory
// reference generateWithUsage before its declaration (vi.mock factories run before imports).
const { generateWithUsage } = vi.hoisted(() => ({ generateWithUsage: vi.fn() }));
vi.mock('@/lib/llm/index', () => ({
  getClient: () => ({ generateWithUsage }),
}));

describe('deriveRatios', () => {
  it('derives both ratios from reported usage', () => {
    const prompt = 'instruction\n' + CALIBRATION_SAMPLE;
    const sampleLineCount = CALIBRATION_SAMPLE.split('\n').length;
    const ratios = deriveRatios(prompt, { promptTokens: 200, completionTokens: 3000 }, sampleLineCount);
    expect(ratios).not.toBeNull();
    expect(ratios!.inputCharsPerToken).toBeCloseTo(prompt.length / 200, 5);
    expect(ratios!.outputTokensPerInputLine).toBeCloseTo(3000 / sampleLineCount, 5);
  });

  it('returns null when usage is missing', () => {
    expect(deriveRatios('x', undefined, 10)).toBeNull();
  });

  it('returns null when prompt or completion tokens are zero (Ollama cached-prompt quirk)', () => {
    expect(deriveRatios('x', { promptTokens: 0, completionTokens: 100 }, 10)).toBeNull();
    expect(deriveRatios('x', { promptTokens: 100, completionTokens: 0 }, 10)).toBeNull();
  });

  it('returns null when token counts are negative (buggy server)', () => {
    expect(deriveRatios('x', { promptTokens: -5, completionTokens: 100 }, 10)).toBeNull();
    expect(deriveRatios('x', { promptTokens: 100, completionTokens: -1 }, 10)).toBeNull();
  });

  it('returns null when the sample has no lines', () => {
    expect(deriveRatios('x', { promptTokens: 100, completionTokens: 100 }, 0)).toBeNull();
  });

  it('CALIBRATION_SAMPLE has enough lines to average tokenizer noise', () => {
    // 20 lines balances input-side averaging (a few hundred chars settles subword-boundary
    // noise) against output-generation cost (each line is ~98 tokens the model must emit, so
    // the sample size drives probe wall-clock). Don't shrink below this floor without weighing
    // both — see the 180s-timeout comment in runCalibrationProbe.
    expect(CALIBRATION_SAMPLE.split('\n').length).toBeGreaterThanOrEqual(15);
    expect(CALIBRATION_SAMPLE).toContain('100||');
    expect(CALIBRATION_SAMPLE).toContain('||+ 95,000.00||');
  });
});

describe('runCalibrationProbe — production extraction integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uses the extraction system prompt, JSON schema, and numbered CC-shaped input', async () => {
    generateWithUsage.mockResolvedValueOnce({
      text: '{"transactions":[]}',
      usage: { promptTokens: 500, completionTokens: 3000 },
    });

    const config: LLMRuntimeConfig = {
      provider: 'lmstudio',
      baseUrl: 'http://localhost:1234',
      model: 'm1',
    };

    await expect(runCalibrationProbe(config)).resolves.toEqual({
      inputCharsPerToken: expect.any(Number),
      outputTokensPerInputLine: expect.any(Number),
    });

    const [baseUrl, model, prompt, options] = generateWithUsage.mock.calls[0];
    expect(baseUrl).toBe(config.baseUrl);
    expect(model).toBe(config.model);
    expect(prompt).toContain('100||04/03/2026 09:15||STARBUCKS MUMBAI');
    expect(prompt).toContain('sourceLine');
    expect(options).toEqual(expect.objectContaining({
      responseFormat: 'json',
      responseSchema: CC_TRANSACTIONS_SCHEMA,
      schemaName: 'transactions',
      systemPrompt: EXTRACTION_SYSTEM_PROMPT,
      stage: 'calibration',
      timeout: 180_000,
    }));
  });
});

describe('ensureModelCalibrated — in-flight dedup and cache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Real store, real calibrationKey — set a known (provider, model) with an empty cache.
    useSettingsStore.setState({
      llmProvider: 'ollama',
      llmServerUrl: 'http://localhost:11434',
      llmModel: 'm1',
      calibrationByModel: {},
    });
  });

  it('cache hit: does not call the model at all', async () => {
    useSettingsStore.setState({
      calibrationByModel: {
        [calibrationKey('ollama', 'm1')!]: { inputCharsPerToken: 2.5, outputTokensPerInputLine: 90 },
      },
    });
    await ensureModelCalibrated({
      provider: 'ollama',
      baseUrl: 'http://localhost:11434',
      model: 'm1',
    });
    expect(generateWithUsage).not.toHaveBeenCalled();
  });

  it('keys the probe and cache by the supplied runtime config, not current UI settings', async () => {
    generateWithUsage.mockResolvedValueOnce({
      text: '{}',
      usage: { promptTokens: 500, completionTokens: 3000 },
    });
    const config: LLMRuntimeConfig = {
      provider: 'lmstudio',
      baseUrl: 'http://localhost:1234',
      model: 'runtime-model',
    };

    await ensureModelCalibrated(config);

    expect(useSettingsStore.getState().calibrationByModel[calibrationKey('lmstudio', 'runtime-model')!]).toEqual({
      inputCharsPerToken: expect.any(Number),
      outputTokensPerInputLine: expect.any(Number),
    });
    expect(useSettingsStore.getState().calibrationByModel[calibrationKey('ollama', 'm1')!]).toBeUndefined();
  });

  it('two concurrent calls for the same model run ONE probe; both settle; one cache write', async () => {
    // Hold the probe pending so both calls are observed in flight together.
    let resolveProbe!: (v: unknown) => void;
    generateWithUsage.mockReturnValue(
      new Promise((r) => {
        resolveProbe = r;
      }),
    );
    const cfg: LLMRuntimeConfig = { provider: 'ollama', baseUrl: 'http://localhost:11434', model: 'm1' };

    const p1 = ensureModelCalibrated(cfg);
    const p2 = ensureModelCalibrated(cfg);

    // Both calls fired while the probe was pending. The second must reuse the first's
    // in-flight promise, not start a second concurrent probe against the model.
    expect(generateWithUsage).toHaveBeenCalledTimes(1);

    resolveProbe({ text: '{}', usage: { promptTokens: 500, completionTokens: 3000 } });
    await Promise.all([p1, p2]);

    expect(generateWithUsage).toHaveBeenCalledTimes(1);
    expect(useSettingsStore.getState().calibrationByModel[calibrationKey('ollama', 'm1')!]).toEqual({
      inputCharsPerToken: expect.any(Number),
      outputTokensPerInputLine: expect.any(Number),
    });
  });

  it('allows one caller to abort without aborting the shared probe for another caller', async () => {
    let resolveProbe!: (v: unknown) => void;
    generateWithUsage.mockReturnValue(
      new Promise((resolve) => {
        resolveProbe = resolve;
      }),
    );
    const config: LLMRuntimeConfig = { provider: 'ollama', baseUrl: 'http://localhost:11434', model: 'm1' };
    const controller = new AbortController();

    const cancelledCaller = ensureModelCalibrated(config, controller.signal);
    const continuingCaller = ensureModelCalibrated(config);
    controller.abort();

    await expect(cancelledCaller).resolves.toBeUndefined();
    expect(generateWithUsage).toHaveBeenCalledTimes(1);
    expect(generateWithUsage.mock.calls[0][3].signal).toBeUndefined();

    let continuingSettled = false;
    void continuingCaller.then(() => { continuingSettled = true; });
    await Promise.resolve();
    expect(continuingSettled).toBe(false);

    resolveProbe({ text: '{}', usage: { promptTokens: 500, completionTokens: 3000 } });
    await continuingCaller;
    expect(continuingSettled).toBe(true);
  });

  it('a second call after the probe settles hits the cache (no second probe)', async () => {
    generateWithUsage.mockResolvedValueOnce({
      text: '{}',
      usage: { promptTokens: 500, completionTokens: 3000 },
    });
    const cfg: LLMRuntimeConfig = { provider: 'ollama', baseUrl: 'http://localhost:11434', model: 'm1' };

    await ensureModelCalibrated(cfg);
    expect(generateWithUsage).toHaveBeenCalledTimes(1);

    await ensureModelCalibrated(cfg);
    expect(generateWithUsage).toHaveBeenCalledTimes(1);
  });

  it('probe failure leaves the cache empty and never rejects (fallback path)', async () => {
    generateWithUsage.mockRejectedValueOnce(new Error('Request timed out'));
    const cfg: LLMRuntimeConfig = { provider: 'ollama', baseUrl: 'http://localhost:11434', model: 'm1' };

    await expect(ensureModelCalibrated(cfg)).resolves.toBeUndefined();
    expect(useSettingsStore.getState().calibrationByModel[calibrationKey('ollama', 'm1')!]).toBeUndefined();
  });
});
