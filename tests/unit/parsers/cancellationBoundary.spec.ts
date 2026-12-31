import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runWithRetry } from '@/lib/parsers/retryEngine';
import { processStatement } from '@/lib/parsers/pipeline';
import { setTestContext } from '../helpers/modelTransport';
const llmConfig = { provider: 'ollama' as const, baseUrl: 'http://localhost:11434', model: 'synthetic' };
beforeEach(() => setTestContext({}));
afterEach(() => vi.unstubAllGlobals());
it('does not retry a native network cancellation or pass it to validation', async () => {
  const fetchBoundary = vi.fn(async () => { throw new DOMException('Stopped', 'AbortError'); });
  vi.stubGlobal('fetch', fetchBoundary); const validate = vi.fn();
  await expect(runWithRetry('{RAW_TEXT}', 'Synthetic text', validate, { stage: 'bank_transactions', maxRetries: 3,
    responseSchema: { type: 'object' }, schemaName: 'synthetic', llmConfig })).rejects.toMatchObject({ kind: 'cancelled' });
  expect(fetchBoundary).toHaveBeenCalledTimes(1); expect(validate).not.toHaveBeenCalled();
});
it('forwards abort to real model discovery and never generates after a late discovery response', async () => {
  const controller = new AbortController(); const paths: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input)); paths.push(url.pathname);
    expect(init?.signal).toBeDefined(); controller.abort();
    expect(init?.signal?.aborted).toBe(true);
    return Response.json({ models: [{ name: 'synthetic', details: { context_length: 8192 } }] });
  });
  await expect(processStatement('2025-11-02 Merchant 100.00', { format: 'pdf', fileName: 'synthetic.pdf', statementType: 'bank',
    defaultCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, llmConfig, signal: controller.signal })).rejects.toMatchObject({ kind: 'cancelled' });
  expect(paths.length).toBeGreaterThan(0); expect(paths).not.toContain('/api/generate');
});
