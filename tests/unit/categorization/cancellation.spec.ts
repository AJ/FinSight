import { afterEach, expect, it, vi } from 'vitest';
import { runCategorizationCore } from '@/lib/categorization/core';
import { categorizeTransactions } from '@/lib/categorization/aiCategorizer';
import { setTestContext } from '../helpers/modelTransport';
import { makeTransaction } from '@tests/unit/factories';
import { SourceType } from '@/models/SourceType';
import '@/lib/categorization/categories';

const rows = [{ id: 'row', description: 'Coffee', amount: 100, type: 'debit' as const, sourceType: SourceType.Bank }];
afterEach(() => vi.restoreAllMocks());

it('rejects already-cancelled local classification before attempting a batch', async () => {
  const controller = new AbortController(); controller.abort(); const generate = vi.fn();
  await expect(runCategorizationCore(rows, { generate, signal: controller.signal, fitsBatch: () => false }))
    .rejects.toMatchObject({ name: 'AbortError' });
  expect(generate).not.toHaveBeenCalled();
});
it('honors cancellation from a progress callback before oversized local fallback', async () => {
  const controller = new AbortController(); const generate = vi.fn();
  await expect(runCategorizationCore(rows, { generate, signal: controller.signal, fitsBatch: () => false,
    onProgress: () => controller.abort() })).rejects.toMatchObject({ name: 'AbortError' });
  expect(generate).not.toHaveBeenCalled();
});
it.each(['late success', 'late error'])('does not convert cancellation into fallback after %s', async outcome => {
  const controller = new AbortController();
  const generate = vi.fn(async () => {
    controller.abort();
    if (outcome === 'late error') throw new Error('Unclassified provider rejection');
    return '[]';
  });
  await expect(runCategorizationCore(rows, { generate, signal: controller.signal })).rejects.toBeDefined();
});
it('propagates native abort errors even without an aborted caller signal', async () => {
  await expect(runCategorizationCore(rows, { generate: async () => { throw new DOMException('Stopped', 'AbortError'); } }))
    .rejects.toMatchObject({ name: 'AbortError' });
});
it('keeps genuine non-cancellation fallback', async () => {
  const result = await runCategorizationCore(rows, { generate: async () => { throw new Error('Server unavailable'); } });
  expect(result).toHaveLength(1); expect(result[0].source).toBe('keyword');
});
it('does not start another batch after cancellation between batches', async () => {
  const controller = new AbortController(); const generate = vi.fn(async () => '[]');
  await expect(runCategorizationCore([...rows, { ...rows[0], id: 'second' }], {
    generate, batchSize: 1, signal: controller.signal,
    onProgress: progress => { if (progress.processed === 1) controller.abort('Cancelled by user'); },
  })).rejects.toBe('Cancelled by user');
  expect(generate).toHaveBeenCalledTimes(1);
});
it('propagates cancellation from real context discovery before generation', async () => {
  setTestContext({}); const controller = new AbortController(); const requests: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    requests.push(String(input)); controller.abort();
    return Response.json({ models: [] });
  });
  try {
    await expect(categorizeTransactions([makeTransaction()], { provider: 'ollama', baseUrl: 'http://localhost:11434',
      model: 'synthetic', signal: controller.signal })).rejects.toMatchObject({ kind: 'cancelled' });
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every(url => !url.endsWith('/api/generate'))).toBe(true);
  } finally { vi.unstubAllGlobals(); }
});
