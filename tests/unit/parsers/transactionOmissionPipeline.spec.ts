import { setTestContext, withModelDiscovery } from '../helpers/modelTransport';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { processStatement } from '@/lib/parsers/pipeline';
import { getExtractionFailures } from '@/lib/review/extractionFailures';
import { requestPrompt } from '@tests/mocks/llmProtocol';


const fetchMock = vi.fn();
const row = { date: '2025-11-02', description: 'First merchant', amount: 100, type: 'debit', sourceLine: 1 };
const second = { date: '2025-11-03', description: 'Second merchant', amount: 200, type: 'debit', sourceLine: 2 };
const source = '2025-11-02 First merchant 100.00\n2025-11-03 Second merchant 200.00';
const drop = { reason: 'amount unclear', rawText: '2025-11-03 Second merchant 200.00' };
const options = { format: 'pdf' as const, defaultCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
  fileName: 'synthetic.pdf', llmConfig: { provider: 'ollama' as const, baseUrl: 'http://localhost:11434', model: 'synthetic' } };
function response(value: unknown) {
  return { ok: true, status: 200, json: async () => ({ response: JSON.stringify(value), done: true, done_reason: 'stop',
    prompt_eval_count: 10, eval_count: 10 }), text: async () => JSON.stringify(value) };
}
beforeEach(() => { setTestContext({ contextLength: undefined }); fetchMock.mockReset(); vi.stubGlobal('fetch', withModelDiscovery(fetchMock)); });
afterEach(() => vi.unstubAllGlobals());
function summary(kind: 'bank' | 'credit_card') {
  return kind === 'bank' ? { statementDate: '2025-11-30', openingBalance: 1000, closingBalance: 700 }
    : { statementDate: '2025-11-30', totalDue: 300, previousBalance: 0, minimumDue: 20, creditLimit: 10000,
      purchasesAndCharges: 300, paymentsReceived: 0 };
}
const failures = (result: Awaited<ReturnType<typeof processStatement>>) => getExtractionFailures({
  format: 'pdf', warnings: result.data!.warnings, sourceMetadata: result.data!.sourceMetadata,
});

describe('PDF omission recovery with identified columns', () => {
  it.each(['bank', 'credit_card'] as const)('uses the %s request and ignores balances, references and narration dates', async kind => {
    const input = 'Date||Description||Ref||Amount||Balance\n2025-11-02||First merchant||88||100||900\n2025-11-03||Books 2025-11-01||57||200||700';
    for (const [change, expected] of [
      [{}, 0], [{ amount: 700 }, 1], [{ amount: 57 }, 1],
      [{ date: '2025-11-01' }, 1], [{ description: '57' }, 1],
    ] as const) {
      const first = { ...row, sourceLine: 2 };
      fetchMock.mockResolvedValueOnce(response(summary(kind))).mockImplementationOnce((_url, init) => {
        const rawText = requestPrompt(JSON.parse(init.body)).split('\n').find(line => line.startsWith('3||'));
        return response({ transactions: [{ ...first, type: 'invalid' }],
          _debug: { droppedTransactions: [{ reason: 'unclear', rawText, sourceLine: 3 }] } });
      }).mockResolvedValueOnce(response({ transactions: [first,
        { ...second, sourceLine: 3, description: 'Books', ...change }] }));
      const result = await processStatement(input, { ...options, statementType: kind });
      expect(result.data?.transactions).toHaveLength(2);
      expect(failures(result)).toHaveLength(expected);
    }
  });
});

describe('PDF extraction and omission recovery use the same statement dates', () => {
  it.each([
    ['11 20 2025', '11 03 2025', '2025-11-03', 0],
    ['11 20 2025', '11 03 2025', '2025-03-11', 1],
    ['11.20.2025', '11.03.2025', '2025-11-03', 0],
    ['11.20.2025', '11.03.2025', '2025-03-11', 1],
  ] as const)('uses %s to check recovery of %s returned as %s', async (anchor, printed, date, remaining) => {
    const rawText = printed + ' Second merchant 200.00';
    const statement = anchor + ' First merchant 100.00\n' + rawText;
    const first = { ...row, date: '2025-11-20', sourceDateText: anchor };
    fetchMock.mockResolvedValueOnce(response(summary('bank')))
      .mockResolvedValueOnce(response({ transactions: [{ ...first, type: 'invalid' }],
        _debug: { droppedTransactions: [{ ...drop, rawText }] } }))
      .mockResolvedValueOnce(response({ transactions: [first, { ...second, date, sourceDateText: printed }] }));
    const result = await processStatement(statement, { ...options, statementType: 'bank' });
    expect(result.success).toBe(true);
    const evidence = result.data?.dateOrderEvidence;
    expect(anchor.includes('.') ? evidence?.dotted : evidence).toMatchObject({ kind: 'determined', order: 'MDY' });
    expect(result.data?.transactions).toHaveLength(2);
    expect(failures(result)).toHaveLength(remaining);
  });
});

describe('A-13 PDF omission propagation', () => {
  it.each(['bank', 'credit_card'] as const)('retains a single-response %s omission without another request', async kind => {
    fetchMock.mockResolvedValueOnce(response(summary(kind)))
      .mockResolvedValueOnce(response({ transactions: [row], _debug: { totalCount: 2, droppedTransactions: [drop] } }));
    const result = await processStatement(source, { ...options, statementType: kind });
    expect(result.success).toBe(true);
    expect(result.data!.transactions).toHaveLength(1);
    expect(failures(result)).toHaveLength(1);
    expect(JSON.stringify(result.data!.sourceMetadata)).not.toContain('Second merchant');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('keeps earlier retry evidence unless the replacement accounts for its row: recovered=%s', async recovered => {
    fetchMock.mockResolvedValueOnce(response(summary('bank')))
      .mockResolvedValueOnce(response({ transactions: [{ ...row, type: 'invalid' }], _debug: { droppedTransactions: [drop] } }))
      .mockResolvedValueOnce(response({ transactions: recovered ? [row, second] : [row] }));
    const result = await processStatement(source, { ...options, statementType: 'bank' });
    expect(result.success).toBe(true);
    expect(failures(result)).toHaveLength(recovered ? 0 : 1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not turn count-only or non-transaction exclusion reports into a missing transaction', async () => {
    fetchMock.mockResolvedValueOnce(response(summary('bank'))).mockResolvedValueOnce(response({ transactions: [row],
      _debug: { totalCount: 99, excludedNonTransactions: [{ reason: 'summary', rawText: 'Opening balance' }] } }));
    expect(failures(await processStatement(source, { ...options, statementType: 'bank' }))).toEqual([]);
  });

  it.each([false, true])('retains chunk reports and handles source-backed overlap recovery: recovered=%s', async recovered => {
    const lines = Array.from({ length: 300 }, (_, index) =>
      `2025-11-02 Merchant ${index + 1} Reference for this synthetic transaction with supporting narration 100.00`);
    const target = lines[175];
    fetchMock.mockResolvedValueOnce(response(summary('bank')))
      .mockResolvedValueOnce(response({ transactions: [{ ...row, description: 'Merchant 1' }],
        _debug: { droppedTransactions: [{ reason: 'unclear', rawText: target, sourceLine: 176 }] } }))
      .mockResolvedValue(response({ transactions: [{ ...row, description: recovered ? 'Merchant 176' : 'Merchant 200',
        sourceLine: recovered ? 176 : 200 }] }));
    const result = await processStatement(lines.join('\n'), { ...options, statementType: 'bank' });
    expect(result.success).toBe(true);
    const chunks = fetchMock.mock.calls.slice(1).map(call => requestPrompt(JSON.parse(call[1].body)));
    expect(chunks[0]).toContain('176||' + target);
    expect(chunks[1]).toContain('176||' + target);
    expect(result.data?.transactions.map(t => t.sourceLine)).toEqual([1, recovered ? 176 : 200]);
    expect(failures(result)).toHaveLength(recovered ? 0 : 1);
  });

  it.each([false, true])('keeps retry omissions through a truncated single-response split: recovered=%s', async recovered => {
    const lines = Array.from({ length: 40 }, (_, index) => `2025-11-02 Merchant ${index + 1} 100.00`);
    fetchMock.mockResolvedValueOnce(response(summary('bank')))
      .mockResolvedValueOnce(response({ transactions: [{ ...row, type: 'invalid' }],
        _debug: { droppedTransactions: [{ reason: 'unclear', rawText: lines[20] }, {}] } }))
      .mockResolvedValueOnce({ ok: true, status: 200,
        json: async () => ({ response: '{', done: true, done_reason: 'length' }), text: async () => '{' })
      .mockResolvedValueOnce(response({ transactions: [{ ...row, description: 'Merchant 1' }] }))
      .mockResolvedValueOnce(response({ transactions: [{ ...row, description: recovered ? 'Merchant 21' : 'Merchant 30',
        sourceLine: recovered ? 21 : 30 }] }));
    const result = await processStatement(lines.join('\n'), { ...options, statementType: 'bank' });
    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(failures(result)).toHaveLength(recovered ? 0 : 1);
    expect(result.data!.warnings.some(warning => warning.includes('omission metadata was malformed'))).toBe(true);
  });
});
