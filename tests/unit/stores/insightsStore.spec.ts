import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INSIGHTS_DEADLINE_MS, insightPeriodKey, useInsightsStore } from '@/lib/store/insightsStore';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { buildInsightEvidence, type InsightScope } from '@/lib/insights/evidence';
import { makeTransaction } from '@tests/unit/factories';
import { SourceType } from '@/types';

const baseUrl = 'http://localhost:1234';
const currency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const fetchBoundary = vi.fn();
const store = () => useInsightsStore.getState();

beforeEach(() => {
  store().clear();
  useSettingsStore.setState({ llmProvider: 'lmstudio', llmServerUrl: baseUrl, llmModel: 'test-model', llmModelContextLength: 16384 });
  fetchBoundary.mockReset();
  vi.stubGlobal('fetch', fetchBoundary);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function input(scope: InsightScope, amount = 100, months = 1) {
  const evidence = buildInsightEvidence({
    transactions: [makeTransaction({ id: 'purchase', sourceType: SourceType.CreditCard,
      date: '2026-10-10', amount, transactionSubType: 'purchase' })],
    budgets: {}, scope, currencyCode: currency.code, today: new Date(2026, 9, 12),
    endingMonth: new Date(2026, 9, 1), months,
  });
  if (!evidence) throw new Error('Missing test evidence');
  return { evidence, provider: 'lmstudio' as const, baseUrl, model: 'test-model' };
}

function modelReply(insights: unknown[] = []) {
  return Response.json({ choices: [{ message: { content: JSON.stringify({ insights }) }, finish_reason: 'stop' }] });
}

describe('insightsStore', () => {
  it('does not send an empty period for generation', async () => {
    const request = input('credit_card');
    const empty = buildInsightEvidence({ scope: 'credit_card', currencyCode: 'INR', budgets: {},
      transactions: [makeTransaction({ date: '2026-08-10', sourceType: SourceType.CreditCard })],
      today: new Date(2026, 9, 12), endingMonth: new Date(2026, 9, 1), months: 1 })!;
    await store().generate({ ...request, evidence: empty });
    expect(store().errors.credit_card?.message).toMatch(/no transactions/i);
    expect(fetchBoundary).not.toHaveBeenCalled();
    expect(store().activeRequest).toBeNull();
  });

  it('retains the exact saved result and timestamp after truncation, then permits a fresh request', async () => {
    const request = input('all');
    const truncated = () => Response.json({ choices: [{ finish_reason: 'length', message: { content: '{"insights":[]}' } }] });
    const valid = { title: 'One purchase', description: 'A recorded purchase.', severity: 'info',
      type: 'anomaly', evidenceIds: ['purchase-1'] };
    fetchBoundary.mockResolvedValueOnce(truncated()).mockResolvedValueOnce(modelReply([valid]))
      .mockResolvedValueOnce(truncated()).mockResolvedValueOnce(modelReply([]));
    await store().generate(request);
    expect(store().errors.all?.message).toMatch(/output limit/i);
    expect(store().errors.all?.message).not.toMatch(/retained/i);
    expect(localStorage.getItem('insights-storage')).toBeNull();
    await store().generate(request);
    const prior = store().results.all!;
    expect(prior.insights[0]).toMatchObject(valid);
    expect(Date.parse(prior.generatedAt)).toBeGreaterThan(0);
    const snapshot = localStorage.getItem('insights-storage');
    await store().generate(request);
    expect(store().activeRequest).toBeNull();
    expect(store().errors.all?.message).toMatch(/previous insights have been retained/i);
    expect(store().results.all).toBe(prior);
    expect(localStorage.getItem('insights-storage')).toBe(snapshot);
    await store().generate(request);
    expect(store().results.all?.insights).toEqual([]);
    expect(store().errors.all).toBeNull();
    expect(fetchBoundary).toHaveBeenCalledTimes(4);
  });
  it('keeps results by scope and replaces a prior result with a successful empty result', async () => {
    fetchBoundary.mockImplementation(() => modelReply());
    const dashboard = input('all');
    const card = input('credit_card');
    const changedDashboard = input('all', 200);
    await store().generate(dashboard);
    await store().generate(card);
    await store().generate(changedDashboard);
    expect(store().results.all).toMatchObject({ identity: changedDashboard.evidence.identity, insights: [] });
    expect(store().results.credit_card?.identity).toBe(card.evidence.identity);
  });

  it('keeps the existing result if regeneration fails and releases the request', async () => {
    const request = input('all');
    fetchBoundary.mockResolvedValueOnce(modelReply()).mockResolvedValueOnce(new Response('{}', { status: 400 }));
    await store().generate(request);
    const previous = store().results.all;
    expect(previous?.identity).toBe(request.evidence.identity);
    await store().generate(request);
    expect(store().results.all).toBe(previous);
    expect(store().errors.all).toMatchObject({ identity: request.evidence.identity, message: expect.any(String) });
    expect(store().activeRequest).toBeNull();
  });

  it('writes only completed results and keeps the entire previous snapshot on a rejected write', async () => {
    fetchBoundary.mockImplementation(() => modelReply());
    const setItem = Storage.prototype.setItem;
    let rejectInsightsWrite = false;
    const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === 'insights-storage' && rejectInsightsWrite) throw new DOMException('Storage full', 'QuotaExceededError');
      setItem.call(this, key, value);
    });
    const insightsWrites = () => writes.mock.calls.filter(([key]) => key === 'insights-storage');
    const original = input('credit_card');
    const next = input('credit_card', 200, 3);
    await store().generate(original);
    expect(insightsWrites()).toHaveLength(1);
    const previous = store().results.credit_card;
    const snapshot = localStorage.getItem('insights-storage');
    expect(previous?.identity).toBe(original.evidence.identity);
    expect(snapshot).not.toBeNull();

    store().rememberCardPeriod(insightPeriodKey(original.evidence));
    expect(insightsWrites()).toHaveLength(1);
    rejectInsightsWrite = true;
    await store().generate(next);
    expect(fetchBoundary).toHaveBeenCalledTimes(2);
    expect(insightsWrites()).toHaveLength(2);
    expect(store().activeRequest).toBeNull();
    expect(store().errors.credit_card?.message).toContain('Could not save insights in this browser');
    expect(store().results.credit_card).toBe(previous);
    expect(store().earlierCardResults).toEqual({});
    expect(localStorage.getItem('insights-storage')).toBe(snapshot);

    rejectInsightsWrite = false;
    await store().generate(next);
    expect(insightsWrites()).toHaveLength(3);
    expect(store().results.credit_card?.identity).toBe(next.evidence.identity);
    expect(store().earlierCardResults[insightPeriodKey(original.evidence)]).toBe(previous);
    expect(store().errors.credit_card).toBeNull();
    expect(localStorage.getItem('insights-storage')).not.toBe(snapshot);
  });

  it('releases an active request even if Clear Data cannot remove the saved snapshot', async () => {
    let finishLate!: (response: Response) => void;
    fetchBoundary.mockResolvedValueOnce(modelReply())
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finishLate = resolve; }));
    await store().generate(input('credit_card'));
    const previous = store().results.credit_card;
    const snapshot = localStorage.getItem('insights-storage');
    const pending = store().generate(input('credit_card', 200));
    await vi.waitFor(() => expect(fetchBoundary).toHaveBeenCalledTimes(2));
    const failure = new DOMException('Storage unavailable', 'SecurityError');
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementationOnce(() => { throw failure; });

    expect(() => store().clear()).toThrow(failure);
    expect(store().activeRequest).toBeNull();
    finishLate(modelReply());
    await pending;
    expect(store().results.credit_card).toBe(previous);
    expect(localStorage.getItem('insights-storage')).toBe(snapshot);

    store().clear();
    expect(store().results).toEqual({});
    expect(localStorage.getItem('insights-storage')).toBeNull();
  });

  it('rejects overlapping generation across scopes even if called twice before the UI updates', async () => {
    let release!: (response: Response) => void;
    fetchBoundary.mockImplementation(() => new Promise<Response>(resolve => { release = resolve; }));
    const running = store().generate(input('credit_card'));
    await store().generate(input('all'));
    await vi.waitFor(() => expect(fetchBoundary).toHaveBeenCalledTimes(1));
    release(modelReply());
    await running;
    expect(store().results.credit_card).toBeDefined();
    expect(store().results.all).toBeUndefined();
    expect(store().activeRequest).toBeNull();
  });

  it('aborts on clear and prevents an old generation from repopulating saved results', async () => {
    let release!: (response: Response) => void;
    fetchBoundary.mockImplementation(() => new Promise<Response>(resolve => { release = resolve; }));
    const running = store().generate(input('credit_card'));
    await vi.waitFor(() => expect(fetchBoundary).toHaveBeenCalledTimes(1));
    const transportSignal: AbortSignal = fetchBoundary.mock.calls[0][1].signal;
    store().clear();
    expect(transportSignal.aborted).toBe(true);
    release(modelReply());
    await running;
    expect(store().results).toEqual({});
    expect(store().errors).toEqual({});
    expect(store().activeRequest).toBeNull();
  });

  it('retains a result for another card period and preserves it on cancellation', async () => {
    let finishLate!: (response: Response) => void;
    fetchBoundary.mockResolvedValueOnce(modelReply()).mockResolvedValueOnce(modelReply())
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finishLate = resolve; }));
    const oneMonth = input('credit_card');
    const threeMonths = input('credit_card', 100, 3);
    await store().generate(oneMonth);
    await store().generate(threeMonths);
    expect(store().earlierCardResults[insightPeriodKey(oneMonth.evidence)]?.identity).toBe(oneMonth.evidence.identity);
    const regeneration = store().generate(threeMonths);
    await vi.waitFor(() => expect(fetchBoundary).toHaveBeenCalledTimes(3));
    store().cancelGeneration();
    await regeneration;
    expect(store().activeRequest).toBeNull();
    expect(store().results.credit_card?.identity).toBe(threeMonths.evidence.identity);
    finishLate(modelReply());
  });

  it('times out even when transport ignores abort and lets the user start a fresh request', async () => {
    let finishLate!: (response: Response) => void;
    fetchBoundary.mockImplementationOnce(() => new Promise<Response>(resolve => { finishLate = resolve; }))
      .mockResolvedValueOnce(modelReply());
    vi.useFakeTimers();
    const expired = input('credit_card');
    const first = store().generate(expired);
    await vi.advanceTimersByTimeAsync(INSIGHTS_DEADLINE_MS - 1);
    expect(store().activeRequest?.identity).toBe(expired.evidence.identity);
    await vi.advanceTimersByTimeAsync(1);
    await first;
    expect(store().activeRequest).toBeNull();
    expect(store().errors.credit_card?.message).toBe('Insights generation timed out. Try again.');
    expect(fetchBoundary).toHaveBeenCalledTimes(1);
    const fresh = input('credit_card', 200);
    await store().generate(fresh);
    finishLate(modelReply());
    await vi.advanceTimersByTimeAsync(0);
    expect(store().results.credit_card?.identity).toBe(fresh.evidence.identity);
    expect(fetchBoundary).toHaveBeenCalledTimes(2);
  });
});
