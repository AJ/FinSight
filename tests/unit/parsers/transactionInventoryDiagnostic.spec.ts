import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isTransactionInventoryDiagnosticEnabled, runTransactionInventoryDiagnostic, validateInventoryReferences } from '../helpers/transactionInventoryDiagnostic';
import { useSettingsStore } from '@/lib/store/settingsStore';

const fetchBoundary = vi.fn<typeof fetch>();
const input = {
  source: 'Date||Description||Amount\n15/07/2025||SHOP||100.00\n16/07/2025||SHOP||100.00',
  statementType: 'bank' as const,
  tables: [{ headerLineIndex: 0, dataRowLineIndexes: [1, 2], columns: [] }],
  rows: Object.freeze([Object.freeze({ sourceLine: 2 })]),
  runtime: { provider: 'lmstudio' as const, baseUrl: 'http://localhost:1234', model: 'inventory-test' },
  contextWindowTokens: 16384,
  runId: 'inventory-run',
};

function response(text = '{"startLines":[2,3]}', finishReason = 'stop') {
  return new Response(JSON.stringify({
    choices: [{ message: { content: text }, finish_reason: finishReason }],
    usage: { prompt_tokens: 100, completion_tokens: 20 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('NEXT_PUBLIC_PDF_TRANSACTION_INVENTORY_DIAGNOSTIC', 'true');
  vi.stubGlobal('fetch', fetchBoundary);
  fetchBoundary.mockReset();
  useSettingsStore.setState({ tokenBudgetProfiles: {} });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('inventory reference validation', () => {
  it('preserves distinct repeated purchases as separate source occurrences', () => {
    expect(validateInventoryReferences({ startLines: [3, 2] }, new Set([2, 3]))).toEqual([2, 3]);
    expect(validateInventoryReferences({ startLines: [] }, new Set([2, 3]))).toEqual([]);
  });
  it.each([null, {}, { startLines: '2' }, { startLines: ['2'] }, { startLines: [2, 2] },
    { startLines: [1] }, { startLines: [4] }, { startLines: [2.5] }])(
    'rejects malformed or unsupported references %j', value => {
      expect(() => validateInventoryReferences(value, new Set([2, 3]))).toThrow();
    });
});

describe('opt-in PDF inventory diagnostic', () => {
  it.each([undefined, 'false', '1', 'TRUE'])('makes no request when the dedicated flag is %s', flag => {
    vi.stubEnv('NEXT_PUBLIC_PDF_TRANSACTION_INVENTORY_DIAGNOSTIC', flag);
    vi.stubEnv('DEBUG_LOGGING', 'true');
    expect(isTransactionInventoryDiagnosticEnabled()).toBe(false);
    return runTransactionInventoryDiagnostic(input).then(() => expect(fetchBoundary).not.toHaveBeenCalled());
  });
  it('cannot run in a production build even with both flags enabled', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('DEBUG_LOGGING', 'true');
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    await runTransactionInventoryDiagnostic(input);
    expect(fetchBoundary).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
  it('logs immutable counts, references and elapsed time from one real client request', async () => {
    vi.stubEnv('DEBUG_LOGGING', 'false');
    fetchBoundary.mockResolvedValueOnce(response());
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    await runTransactionInventoryDiagnostic(input);
    expect(fetchBoundary, JSON.stringify(log.mock.calls)).toHaveBeenCalledTimes(1);
    expect(input.rows).toEqual([{ sourceLine: 2 }]);
    expect(log).toHaveBeenCalledWith('[tests/unit/helpers/transactionInventoryDiagnostic.ts:runTransactionInventoryDiagnostic]', 'PDF transaction inventory diagnostic', expect.stringContaining('"requests":1'));
    expect(log.mock.calls[0][2]).toContain('"inventoryOnlyStartLines":[3]');
    expect(log.mock.calls[0][2]).toContain('"inventoryCount":2');
    expect(log.mock.calls[0][2]).toContain('"extractedCount":1');
    expect(log.mock.calls[0][2]).toContain('"elapsedMilliseconds":');
    expect(log.mock.calls[0][2]).not.toContain('SHOP');
  });
  it.each([
    ['{"startLines":[1]}', 'stop'], ['{"startLines":[2,2]}', 'stop'],
    ['{"startLines":[2,3]}', 'length'], ['not JSON', 'stop'],
  ])('reports inconclusive without retrying %s / %s', async (text, finish) => {
    fetchBoundary.mockResolvedValueOnce(response(text, finish));
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    await runTransactionInventoryDiagnostic(input);
    expect(fetchBoundary).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][2]).toContain('"status":"inconclusive"');
    expect(input.rows).toEqual([{ sourceLine: 2 }]);
  });
  it('does not retry a transport/server failure or reject the import', async () => {
    fetchBoundary.mockResolvedValueOnce(new Response('server failed', { status: 500 }));
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    await expect(runTransactionInventoryDiagnostic(input)).resolves.toBeUndefined();
    expect(fetchBoundary).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][2]).toContain('"status":"inconclusive"');
  });
  it.each([undefined, 10])('skips unknown or insufficient context capacity %s', async contextWindowTokens => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    await runTransactionInventoryDiagnostic({ ...input, contextWindowTokens });
    expect(fetchBoundary).not.toHaveBeenCalled();
    expect(log.mock.calls[0][2]).toContain('"requests":0');
    expect(log.mock.calls[0][2]).toContain('"status":"inconclusive"');
  });
  it('never dispatches a pre-cancelled diagnostic', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(runTransactionInventoryDiagnostic({ ...input, signal: controller.signal })).rejects.toThrow();
    expect(fetchBoundary).not.toHaveBeenCalled();
  });
  it('propagates cancellation during the request without publishing a result or retrying', async () => {
    const controller = new AbortController();
    fetchBoundary.mockImplementationOnce(async () => {
      controller.abort();
      throw new DOMException('Cancelled', 'AbortError');
    });
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    await expect(runTransactionInventoryDiagnostic({ ...input, signal: controller.signal })).rejects.toThrow();
    expect(fetchBoundary).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
  });
});

it('reports each omission and shows how wrong references can mimic missing rows', async () => {
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  for (const references of [[2, 3], [2], [3], [999, 999]]) {
    fetchBoundary.mockResolvedValueOnce(response('{"startLines":[2,3]}'));
    await runTransactionInventoryDiagnostic({ ...input, rows: references.map(sourceLine => ({ sourceLine })) });
    const report = JSON.parse(log.mock.calls[log.mock.calls.length - 1][2]);
    expect(report.inventoryStartLines).toEqual([2, 3]);
    expect(report.inventoryOnlyStartLines).toEqual([2, 3].filter(line => !references.includes(line)));
    expect(report.invalidExtractedReferenceCount).toBe(references.includes(999) ? 2 : 0);
  }
  expect(fetchBoundary).toHaveBeenCalledTimes(4);
});
