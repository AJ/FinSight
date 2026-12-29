import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runPreReviewPipeline } from '@/lib/pipelines/preReviewPipeline';
import { reviewSessionRepository } from '@/lib/review/reviewSessionRepository';
import { makeTransaction } from '@tests/unit/factories';
import { extractionTransport } from '../helpers/extractionTransport';
import { pdfjsFixture } from '../helpers/pdfjsFixture';
import { setTestContext } from '../helpers/modelTransport';
vi.mock('pdfjs-dist', async () => {
  const { pdfjsFixture } = await import('../helpers/pdfjsFixture');
  return { GlobalWorkerOptions: {}, getDocument: () => pdfjsFixture.open() };
});
const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
function deferred<T>() {
  let resolve: (value: T) => void = () => { throw new Error('Uninitialized'); };
  const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve };
}
const csv = (name: string) => new File(['Date,Description,Debit,Credit\n2025-11-02,First merchant,100,'], name);
const input = { file: csv('old.csv'), provider: 'ollama' as const, baseUrl: 'http://localhost:11434',
  model: 'synthetic', defaultCurrency: INR, statementType: 'bank' as const };
const realResponse = extractionTransport([{ date: '2025-11-02', description: 'First merchant', amount: 100, type: 'debit', sourceLine: 1 }]);
beforeEach(() => { setTestContext({}); pdfjsFixture.text = '2025-11-02 First merchant 100.00'; pdfjsFixture.waitForText = undefined; vi.stubGlobal('fetch', realResponse); });
afterEach(() => vi.unstubAllGlobals());
function seedReview() {
  reviewSessionRepository.save({ transactions: [makeTransaction()], currency: INR, format: 'csv', statementType: 'bank', fileName: 'existing.csv', parseDate: new Date(), warnings: [] });
  return sessionStorage.getItem('review-session-v1');
}
it('rejects an already-cancelled import without any network request or review mutation', async () => {
  const stored = seedReview(); const controller = new AbortController(); controller.abort();
  const fetchBoundary = vi.fn(realResponse); vi.stubGlobal('fetch', fetchBoundary);
  await expect(runPreReviewPipeline({ ...input, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetchBoundary).not.toHaveBeenCalled(); expect(sessionStorage.getItem('review-session-v1')).toBe(stored);
});
it('ignores PDF text delivered after cancellation without replacing an existing review', async () => {
  const stored = seedReview(); const entered = deferred<void>(); const held = deferred<void>();
  pdfjsFixture.waitForText = () => { entered.resolve(); return held.promise; };
  const controller = new AbortController();
  const result = runPreReviewPipeline({ ...input, file: new File(['pdf'], 'old.pdf'), signal: controller.signal });
  const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' });
  await entered.promise; controller.abort(); held.resolve(); await rejected;
  expect(sessionStorage.getItem('review-session-v1')).toBe(stored);
});
it.each(['cancelled', 'superseded'] as const)('ignores %s classification delivered after a newer review is saved', async reason => {
  const entered = deferred<void>(); const held = deferred<void>(); let first = true; let current = true;
  vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
    if (first && args[1]?.method === 'POST') { first = false; entered.resolve(); await held.promise; }
    return realResponse(...args);
  });
  const controller = new AbortController();
  const old = runPreReviewPipeline({ ...input, signal: controller.signal, isCurrent: () => current });
  const rejected = expect(old).rejects.toMatchObject(reason === 'cancelled' ? { kind: 'cancelled' } : { name: 'AbortError' });
  await entered.promise;
  await runPreReviewPipeline({ ...input, file: csv('new.csv') });
  const newer = sessionStorage.getItem('review-session-v1');
  if (reason === 'cancelled') controller.abort(); else current = false;
  held.resolve(); await rejected;
  expect(reviewSessionRepository.load()?.fileName).toBe('new.csv');
  expect(sessionStorage.getItem('review-session-v1')).toBe(newer);
});
