import { afterEach, describe, expect, it, vi } from 'vitest';
import { runPreReviewPipeline } from '@/lib/pipelines/preReviewPipeline';
import { reviewSessionRepository } from '@/lib/review/reviewSessionRepository';
import '@/lib/categorization/categories';

// File selection, cancellation and final UI events are exercised in statementUploadFlows.
function upload(signal?: AbortSignal) {
  return runPreReviewPipeline({
    file: new File(['Date,Description,Debit,Credit\n2025-10-03,PRIVATE CAFE,USD 12.50,'], 'statement.csv', { type: 'text/csv' }),
    statementType: 'bank',
    provider: 'ollama',
    baseUrl: 'http://localhost:11434',
    model: 'offline',
    defaultCurrency: { code: 'INR', name: 'Indian Rupee', symbol: '₹' },
    signal,
  });
}

function observeUpload() {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Offline')));
  vi.stubEnv('SENSITIVE_DEBUG_LOGGING', 'true');
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  return () => output.mock.calls.filter(([, event]) => event === 'currency evidence')
    .map(([, , payload]) => JSON.parse(String(payload)));
}

describe('upload diagnostics with the real CSV reader and Review repository', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    sessionStorage.clear();
  });

  it('links classified and staged amounts to the stored row without copying its description', async () => {
    const evidence = observeUpload();
    await upload();
    const row = reviewSessionRepository.load()?.transactions[0];
    expect(row?.amount).toBe(12.5);
    const events = evidence().filter(e => ['classified transactions', 'review staged'].includes(e.stage));
    expect(events.map(e => e.stage)).toEqual(['classified transactions', 'review staged']);
    for (const event of events) {
      expect(event.rows).toMatchObject([{ id: row?.id, amount: 12.5, billedCurrency: 'USD' }]);
      expect(JSON.stringify(event)).not.toContain('PRIVATE CAFE');
    }
  });

  it('never reports a staged review if the browser refuses the write', async () => {
    const evidence = observeUpload();
    const save = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, key, value) {
      if (key === 'review-session-v1') throw new DOMException('Full', 'QuotaExceededError');
      save.call(this, key, value);
    });
    await expect(upload()).rejects.toThrow('Full');
    const stages = evidence().map(event => event.stage);
    expect(stages).toContain('classified transactions');
    expect(stages).not.toContain('review staged');
    expect(sessionStorage.getItem('review-session-v1')).toBeNull();
  });

  it('aborts before classification without announcing a result', async () => {
    const evidence = observeUpload();
    const controller = new AbortController();
    controller.abort();
    await expect(upload(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(evidence()).toEqual([]);
    expect(sessionStorage.getItem('review-session-v1')).toBeNull();
  });
});
