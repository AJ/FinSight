import { afterEach, describe, it, expect, vi } from 'vitest';
import { processStatement } from '@/lib/parsers/pipeline';
import { setTestContext, withModelDiscovery } from '../helpers/modelTransport';

const mockFetch = vi.fn();
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('transaction input diagnostics', () => {
  it.each([undefined, '3||Date||Description||Amount'])('logs the full input and exact outgoing ranges with header %s', async tableHeader => {
    vi.stubEnv('SENSITIVE_DEBUG_LOGGING', 'true');
    using consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal('fetch', withModelDiscovery(mockFetch));
    setTestContext({ contextLength: undefined, provider: 'ollama', modelId: 'm' });

    // 300 lines -> static chunking (2 chunks). Bank type avoids the CC
    // summary pass shape differences; the point is only the dump ordering.
    const longText = [
      'Statement of Account',
      '',
      'Date||Description||Amount',
      ...Array.from({ length: 297 }, (_, i) => `02/04/2025||Merchant ${i + 1}||${(i + 1) * 10}.00`),
    ].join('\n');

    mockFetch
      .mockResolvedValueOnce(Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({ response: JSON.stringify({ statementDate: '2025-02-01', statementPeriodStart: '2025-02-01', statementPeriodEnd: '2025-02-28', accountNumber: '0', accountHolderName: 'X', bankName: 'Y', accountType: 'savings', openingBalance: 1, closingBalance: 2 }), prompt_eval_count: 1, eval_count: 1 }),
        text: () => Promise.resolve(''),
      }))
      .mockResolvedValueOnce(Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({ response: JSON.stringify({ tableHeader, transactions: [{ date: '2025-04-02', description: 'Merchant 1', amount: 10, type: 'debit', sourceLine: 4 }] }), prompt_eval_count: 1, eval_count: 1 }),
        text: () => Promise.resolve(''),
      }))
      .mockResolvedValueOnce(Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({ response: JSON.stringify({ transactions: [{ date: '2025-04-02', description: 'Merchant 173', amount: 1730, type: 'debit', sourceLine: 176 }] }), prompt_eval_count: 1, eval_count: 1 }),
        text: () => Promise.resolve(''),
      }));

    const result = await processStatement(longText, {
      format: 'pdf',
      defaultCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      fileName: 't.pdf',
      statementType: 'bank',
      llmConfig: { provider: 'ollama', baseUrl: 'http://localhost:11434', model: 'm' },
    });
    expect(result.success).toBe(true);

    const logged = consoleSpy.mock.calls.map((call, index) => ({
      label: String(call[1]), payload: call[2], source: call[3], index,
    }));
    const partLogs = logged.filter(entry => entry.label.includes('transactions input dump part '));
    const preparedSources = logged.filter(entry => entry.label === 'bank_transactions: prepared source input');
    const dispatches = logged.filter(entry => entry.label === 'HTTP dispatch' && entry.payload?.stage === 'bank_transactions');

    // Sliced emission: one entry per ~60 lines, numbered sequentially. The
    // 300-line fixture yields five parts. A single giant entry must NOT exist
    // (the user's browser silently dropped it).
    expect(partLogs).toHaveLength(5);
    expect(logged.some(entry => entry.label.includes('full numbered text')), 'no single giant entry').toBe(false);
    for (let i = 0; i < partLogs.length; i++) {
      expect(partLogs[i].label).toContain(`part ${i + 1} of ${partLogs.length}`);
      expect(partLogs[i].payload).toMatchObject({ chunkingUsed: true });
    }
    const reconstructed = partLogs.map(entry => (entry.payload as { text: string }).text).join('\n');
    const lines = longText.split('\n').map((line, i) => String(i + 1) + '||' + line);
    expect(reconstructed).toBe(lines.join('\n'));
    expect(preparedSources.map(entry => entry.source)).toEqual([
      lines.slice(0, 180).join('\n'), (tableHeader ? tableHeader + '\n' : '') + lines.slice(175).join('\n'),
    ]);
    const plannedChunks = (partLogs[0].payload as { totalChunks: number }).totalChunks;
    expect(plannedChunks).toBeGreaterThan(1);
    expect(logged.some(entry => entry.label.includes('transactions chunk dump '))).toBe(false);
    expect(preparedSources).toHaveLength(plannedChunks);
    expect(dispatches).toHaveLength(plannedChunks);
    expect(partLogs.at(-1)!.index).toBeLessThan(preparedSources[0].index);
    for (let i = 0; i < plannedChunks; i++) {
      const prepared = preparedSources[i];
      const dispatch = dispatches[i];
      expect(prepared.payload).toMatchObject({
        workId: dispatch.payload.workId,
        sourceStartLine: expect.any(Number),
        sourceEndLine: expect.any(Number),
      });
      expect(JSON.parse(mockFetch.mock.calls[i + 1][1].body).prompt).toContain(prepared.source);
      expect(prepared.index).toBeLessThan(dispatch.index);
    }
  });
});
