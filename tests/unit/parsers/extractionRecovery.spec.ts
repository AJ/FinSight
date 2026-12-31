import { afterEach, expect, it, vi } from 'vitest';

import { setTestContext, withModelDiscovery } from '../helpers/modelTransport';
import { processStatement } from '@/lib/parsers/pipeline';

// Initialize the real logger in development mode before the pipeline imports it.
vi.hoisted(() => vi.stubEnv('NODE_ENV', 'development'));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const purchase = { date: '2025-04-22', description: 'TESTSHOP', type: 'debit', sourceLine: 2, amount: 50 };
const balance = { ...purchase, description: 'Opening Balance', sourceLine: 1, amount: 900 };
const valid = { transactions: [purchase] };
const cut = Symbol('truncated');

async function extract(count: number, replies: unknown[], capacity?: number) {
  setTestContext({ contextLength: capacity, provider: 'ollama', modelId: 'm' });
  const requests: { headers: Headers; prompt: string }[] = [];
  vi.stubGlobal('fetch', withModelDiscovery(async (_, init) => {
    const headers = new Headers(init?.headers);
    const summary = headers.get('X-Extraction-Stage') === 'bank_summary';
    const content = summary ? { statementDate: '2025-04-30', openingBalance: 900, closingBalance: 850 }
      : replies[requests.length];
    if (!summary) requests.push({ headers, prompt: JSON.parse(String(init?.body)).prompt });
    return Response.json({ response: content === cut ? '{"transactions":['
      : typeof content === 'string' ? content : JSON.stringify(content),
      done: true, done_reason: content === cut ? 'length' : 'stop', prompt_eval_count: 10, eval_count: 10 });
  }));
  const lines = ['22/04/2025 Opening Balance 900', ...Array.from({ length: count - 1 },
    (_, i) => '22/04/2025 TESTSHOP ' + (50 + i))];
  const result = await processStatement(lines.join('\n'), { format: 'pdf', statementType: 'bank',
    fileName: 'bank.pdf', defaultCurrency: { code: 'INR', name: 'Indian Rupee', symbol: '₹' },
    llmConfig: { provider: 'ollama', baseUrl: 'http://localhost:11434', model: 'm' } });
  return { requests, result, lines };
}

it('keeps request identities visible in development without exposing statement or reply text', async () => {
  vi.stubEnv('SENSITIVE_DEBUG_LOGGING', 'false');
  vi.stubEnv('DEBUG_LOGGING', 'false');
  using logs = vi.spyOn(console, 'log').mockImplementation(() => {});
  using warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { result, requests } = await extract(4, ['malformed-private-reply', valid]);
  expect(result.success).toBe(true);
  const starts = logs.mock.calls.filter(call => call[1] === 'bank_transactions: generation started');
  expect(starts.map(call => call[2].cause)).toEqual(['initial', 'json-retry']);
  expect(starts[1][2].generationId).toBe(decodeURIComponent(requests[1].headers.get('X-Extraction-Generation')!));
  expect(JSON.stringify([...logs.mock.calls, ...warnings.mock.calls]))
    .not.toMatch(/TESTSHOP|malformed-private-reply|prepared source input|transactions input dump|raw response/);
});

it.each([4, 24])('does not repeat an unsplittable %i-line request even if another result would succeed', async n => {
  const { requests, result } = await extract(n, [cut, valid]);
  expect(requests).toHaveLength(1);
  expect(result.success).toBe(false);
  expect(result.errors.join(' ')).toMatch(/truncated/i);
});

it('recovers both halves immediately above the split limit without resending the parent', async () => {
  const { requests, result } = await extract(25, [cut, valid,
    { transactions: [{ ...purchase, sourceLine: 25, amount: 73 }] }]);
  expect(result.success).toBe(true);
  expect(result.data?.transactions.map(row => row.amount)).toEqual([50, 73]);
  expect(requests.map(({ headers: h }) => [h.get('X-Source-Start-Line'), h.get('X-Source-End-Line')]))
    .toEqual([['1', '25'], ['1', '15'], ['11', '25']]);
  expect(new Set(requests.map(r => r.headers.get('X-Request-Id'))).size).toBe(3);
  for (const { headers } of requests.slice(1)) {
    expect(headers.get('X-Extraction-Parent')).toBe(requests[0].headers.get('X-Extraction-Work'));
    expect(headers.get('X-Extraction-Cause')).toBe('output-truncation-split');
  }
});

it('keeps the failed child range distinct from its successful sibling', async () => {
  const bad = { transactions: [{ ...purchase, sourceLine: 20, type: 'bad' }] };
  const { requests, result } = await extract(30, [cut, valid, bad, bad, bad]);
  expect(requests).toHaveLength(5);
  expect(result.data?.transactions.map(row => row.amount)).toEqual([50]);
  expect(result.data?.sourceMetadata?.failedChunks).toEqual(['Statement lines 14–30']);
  expect(result.data?.sourceMetadata?.extractionFailures).toEqual([{
    location: 'Statement lines 14–30', reason: 'The transaction type could not be identified as a debit or credit.',
  }]);
  expect(result.warnings.join(' ')).toContain('Statement lines 14–30');
});

it.each([false, true])('targets the original array position after skipping a balance (duplicate %s)', async duplicate => {
  vi.stubEnv('SENSITIVE_DEBUG_LOGGING', 'true');
  using warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
  using logs = vi.spyOn(console, 'log').mockImplementation(() => {});
  const rows = duplicate ? [balance, purchase, purchase] : [balance, { ...purchase, sourceLine: 999 }];
  const { result, requests } = await extract(4, ['{', { transactions: rows }, valid]);
  expect(result.success).toBe(true);
  expect(requests).toHaveLength(3);
  expect(requests[2].prompt).toContain('Transaction[' + (rows.length - 1) + ']: sourceLine');
  const failure = warnings.mock.calls.find(call => call[1] === 'bank_transactions: validation failed');
  expect(failure?.[2].errors[0]).toContain('Returned transaction ' + rows.length +
    ' (reported source line ' + rows.at(-1)?.sourceLine + '; association unverified)');
  expect(logs.mock.calls.filter(call => call[1] === 'bank_transactions: prepared source input')).toHaveLength(1);
  const causes = ['initial', 'json-retry', 'validation-retry'];
  expect(requests.map(r => r.headers.get('X-Extraction-Cause'))).toEqual(causes);
  for (const event of ['request budget', 'generation started', 'response received', 'raw response']) {
    const entries = logs.mock.calls.filter(call => call[1] === 'bank_transactions: ' + event);
    expect(entries.map(call => call[2].cause)).toEqual(causes);
    expect(entries.map(call => call[2].generationId)).toEqual(requests.map(r =>
      decodeURIComponent(r.headers.get('X-Extraction-Generation')!)));
  }
  expect(failure?.[2].cause).toBe('json-retry');
  const snapshots = logs.mock.calls.filter(call => call[1] === 'currency evidence')
    .map(call => JSON.parse(String(call[2]))).filter(snapshot => snapshot.generationId);
  expect(snapshots.map(snapshot => [snapshot.stage, snapshot.cause])).toEqual([
    ['bank_transactions: parsed', 'json-retry'],
    ['bank_transactions: parsed', 'validation-retry'],
    ['bank_transactions: validated', 'validation-retry'],
  ]);
  expect(warnings.mock.calls.find(call => call[1] === 'validation rejected response')?.[2])
    .toMatchObject({ cause: 'json-retry', attempt: 2, transactionCount: rows.length });
});

it('reports actual sequential ranges even when one initial range becomes multiple requests', async () => {
  vi.stubEnv('SENSITIVE_DEBUG_LOGGING', 'true');
  using logs = vi.spyOn(console, 'log').mockImplementation(() => {});
  const { requests, lines } = await extract(60, [valid, { transactions: [{ ...purchase, sourceLine: 60 }] }], 16384);
  const prepared = logs.mock.calls.filter(call => call[1] === 'bank_transactions: prepared source input');
  expect(requests).toHaveLength(2);
  expect(prepared).toHaveLength(requests.length);
  requests.forEach(({ headers, prompt }, i) => {
    const start = Number(headers.get('X-Source-Start-Line'));
    const end = Number(headers.get('X-Source-End-Line'));
    const expected = lines.slice(start - 1, end).map((line, j) => (start + j) + '||' + line).join('\n');
    expect(prepared[i][3]).toBe(expected);
    expect(prompt).toContain(expected);
  });
});

