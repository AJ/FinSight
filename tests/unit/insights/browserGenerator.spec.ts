import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateEvidenceInsights } from '@/lib/insights/browserGenerator';
import { buildEvidencePrompt, getEvidenceSystemPrompt } from '@/lib/insights/evidencePrompt';
import { useSettingsStore } from '@/lib/store/settingsStore';
import type { InsightEvidence } from '@/lib/insights/evidence';

const fetchMock = vi.fn<typeof fetch>();
const runtime = { provider: 'lmstudio' as const, baseUrl: 'http://localhost:1234', model: 'test-model' };
const evidence: InsightEvidence = { version: 1, scope: 'all', currencyCode: 'INR',
  start: '2026-09-01', end: '2026-09-30', observedRows: 2, identity: 'input-1', findings: [
    { id: 'category-groceries', family: 'category', scope: 'all', start: '2026-09-01', end: '2026-09-30',
      label: 'Groceries', facts: ['Share of all positive category totals: 42.0%'], category: 'groceries' },
  ] };

function reply(insights: unknown): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ insights }) }, finish_reason: 'stop' }] }));
}

beforeEach(() => {
  fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock);
  useSettingsStore.setState({ llmProvider: 'lmstudio', llmServerUrl: runtime.baseUrl, llmModel: runtime.model,
    llmModelContextLength: 16384, tokenBudgetProfiles: {} });
});
afterEach(() => { vi.unstubAllGlobals(); });

const ollama = { provider: 'ollama' as const, baseUrl: 'http://localhost:11434', model: 'qwen3:4b' };

describe.each([runtime, ollama])('$provider Insights requests', provider => {
  const options = { ...provider, evidence };
  const isOllama = provider.provider === 'ollama';
  const endpoint = provider.baseUrl + (isOllama ? '/api/generate' : '/v1/chat/completions');
  function configure(capacity: number | null) {
    useSettingsStore.setState({ llmProvider: provider.provider, llmModel: provider.model,
      llmServerUrl: provider.baseUrl, llmModelContextLength: capacity, tokenBudgetProfiles: {} });
  }
  function response(text: string, reason = 'stop') {
    return Response.json(isOllama ? { response: text, done: true, done_reason: reason }
      : { choices: [{ message: { content: text }, finish_reason: reason }] });
  }

  it.each(['{"insights":[', '{"insights":[]}', ''])('rejects a length stop with text "%s" without retry', async text => {
    configure(16384);
    fetchMock.mockResolvedValueOnce(response(text, 'length'));
    await expect(generateEvidenceInsights(options)).rejects.toThrow(/output limit/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports invalid JSON separately when the provider finished normally', async () => {
    configure(16384);
    fetchMock.mockResolvedValueOnce(response('{"insights":['));
    await expect(generateEvidenceInsights(options)).rejects.toThrow(/valid JSON/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a one-token reply and reserves enough space for one concise insight', async () => {
    // Unmeasured input uses 2.3 characters/token plus 10% safety. Use the
    // actual two message bodies, including the instructions for one entry.
    const instructions = getEvidenceSystemPrompt('₹', 1);
    const input = Math.ceil((instructions.length + buildEvidencePrompt(evidence).length) / 2.3 * 1.1);
    for (const space of [1, 127]) {
      configure(input + space);
      await expect(generateEvidenceInsights(options)).rejects.toThrow(/context window/i);
      expect(fetchMock).not.toHaveBeenCalled();
    }
    configure(input + 128);
    fetchMock.mockResolvedValueOnce(response('{"insights":[]}'));
    await expect(generateEvidenceInsights(options)).resolves.toEqual({ insights: [], rejected: 0 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(endpoint);
    const body = JSON.parse(String(init?.body));
    expect(isOllama ? body.options.num_predict : body.max_tokens).toBe(128);
    expect(isOllama ? body.system : body.messages[0].content).toMatch(/up to 1 useful insight\b/);
  });

  it('does not invent a context size or a response limit when discovery fails', async () => {
    configure(null);
    fetchMock.mockImplementation(async url => String(url) === endpoint
      ? response('{"insights":[]}') : new Response(null, { status: 503 }));
    await expect(generateEvidenceInsights(options)).resolves.toMatchObject({ insights: [] });
    const posts = fetchMock.mock.calls.filter(([url]) => String(url) === endpoint);
    expect(posts).toHaveLength(1);
    const body = JSON.parse(String(posts[0][1]?.body));
    expect(body.max_tokens).toBeUndefined();
    expect(body.options?.num_predict).toBeUndefined();
    expect(body.options?.num_ctx).toBeUndefined();
  });

  it.each(['discovery', 'generation'])('cancels %s without sending another request', async phase => {
    configure(phase === 'discovery' ? null : 16384);
    const controller = new AbortController();
    fetchMock.mockImplementation((_url, init) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    }));
    const pending = generateEvidenceInsights({ ...options, signal: controller.signal });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url) === endpoint).toBe(phase === 'generation');
    controller.abort();
    await expect(pending).rejects.toMatchObject({ kind: 'cancelled' });
    expect(init?.signal?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('preserves a provider rejection without retrying', async () => {
    configure(16384);
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'Request refused' }, { status: 400 }));
    await expect(generateEvidenceInsights(options)).rejects.toMatchObject({ kind: 'request-rejected' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

it('discovers the selected Ollama model and sends separate instructions with a capped response', async () => {
  useSettingsStore.setState({ llmProvider: 'ollama', llmModel: ollama.model,
    llmServerUrl: ollama.baseUrl, llmModelContextLength: null });
  fetchMock.mockResolvedValueOnce(Response.json({ models: [{ name: 'other' }, { name: ollama.model }] }))
    .mockResolvedValueOnce(Response.json({ parameters: 'num_ctx 8192' }))
    .mockResolvedValueOnce(Response.json({ done: true, done_reason: 'stop', response: '{"insights":[]}' }));
  await generateEvidenceInsights({ ...ollama, evidence });
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['tags', 'show', 'generate'].map(p => ollama.baseUrl + '/api/' + p));
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).name).toBe(ollama.model);
  const request = fetchMock.mock.calls[2][1];
  expect(request?.method).toBe('POST');
  const body = JSON.parse(String(request?.body));
  expect(body).toMatchObject({ model: ollama.model, system: getEvidenceSystemPrompt('₹'),
    prompt: buildEvidencePrompt(evidence), stream: false,
    options: { temperature: 0.05, num_ctx: 8192, num_predict: 2000 } });
  expect(body.format).toBeUndefined();
});

describe('current evidence-backed Insights generator', () => {
  it('sends exact evidence and retains only a supported model finding', async () => {
    fetchMock.mockResolvedValueOnce(reply([
      { type: 'category_trend', title: 'Grocery share', description: 'Groceries are 42% of category totals.',
        severity: 'info', category: 'groceries', evidenceIds: ['category-groceries'] },
      { type: 'anomaly', title: 'Unsupported', description: 'No linked anomaly fact.', severity: 'info',
        evidenceIds: ['category-groceries'] },
    ]));
    const result = await generateEvidenceInsights({ ...runtime, evidence });
    expect(result).toMatchObject({ rejected: 1, insights: [{ title: 'Grocery share', evidenceIds: ['category-groceries'] }] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, request] = fetchMock.mock.calls[0];
    expect(url).toBe('http://localhost:1234/v1/chat/completions');
    const body = JSON.parse(String(request?.body));
    expect(body.messages).toEqual([
      { role: 'system', content: getEvidenceSystemPrompt('₹') },
      { role: 'user', content: buildEvidencePrompt(evidence) },
    ]);
    expect(body.temperature).toBe(0.05);
    expect(body.response_format).toBeUndefined();
    expect(body.max_tokens).toBeGreaterThan(0);
  });

  it('blocks mixed-currency evidence before any model or discovery call', async () => {
    await expect(generateEvidenceInsights({ ...runtime, evidence: {
      ...evidence, monetaryIssue: 'Cannot combine billed currencies (INR, USD).',
    } })).rejects.toThrow('Cannot combine billed currencies');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([undefined, '', '   '])('rejects an unconfigured model %s before dispatch', async model => {
    await expect(generateEvidenceInsights({ ...runtime, model, evidence })).rejects.toThrow('requires a model');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('discovers context through the real LM Studio adapter before generation', async () => {
    useSettingsStore.setState({ llmModelContextLength: null });
    fetchMock.mockImplementation(async input => {
      const url = String(input);
      if (url.endsWith('/api/v1/models')) return new Response(JSON.stringify({ models: [
        { key: runtime.model, loaded_instances: [{ config: { context_length: 4096 } }] },
      ] }));
      if (url.endsWith('/v1/models')) return new Response(JSON.stringify({ data: [{ id: runtime.model }] }));
      if (url.endsWith('/v1/chat/completions')) return reply([]);
      throw new Error(`Unexpected request: ${url}`);
    });
    await generateEvidenceInsights({ ...runtime, evidence });
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      'http://localhost:1234/api/v1/models',
      'http://localhost:1234/v1/chat/completions',
    ]);
    const body = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(body.max_tokens).toBeGreaterThan(0);
    expect(body.max_tokens).toBeLessThanOrEqual(2000);
  });

  it('does not dispatch generation when the real budget check rejects the required prompt', async () => {
    useSettingsStore.setState({ llmModelContextLength: 100 });
    await expect(generateEvidenceInsights({ ...runtime, evidence })).rejects.toThrow('context window');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects an unsupported evidence reference rather than presenting a fabricated insight', async () => {
    fetchMock.mockResolvedValueOnce(reply([{ type: 'category_trend', title: 'Invented',
      description: 'No supporting fact exists.', severity: 'info', evidenceIds: ['unknown'] }]));
    await expect(generateEvidenceInsights({ ...runtime, evidence })).rejects.toThrow('without valid supporting evidence');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('surfaces an invalid successful provider reply without a transport retry', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: 42 } }] })));
    await expect(generateEvidenceInsights({ ...runtime, evidence })).rejects.toMatchObject({ kind: 'invalid-response' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
