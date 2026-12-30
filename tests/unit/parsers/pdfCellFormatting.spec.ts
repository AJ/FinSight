import { setTestContext, withModelDiscovery } from '../helpers/modelTransport';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { processStatement } from '@/lib/parsers/pipeline';
import { requestPrompt } from '@tests/mocks/llmProtocol';


const fetchMock = vi.fn();
const row = { date: '2025-11-02', description: 'First merchant', amount: 100, type: 'debit', sourceLine: 1 };
const second = { date: '2025-11-03', description: 'Second merchant', amount: 200, type: 'debit', sourceLine: 2 };
const options = { format: 'pdf' as const, defaultCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
  fileName: 'synthetic.pdf', llmConfig: { provider: 'ollama' as const, baseUrl: 'http://localhost:11434', model: 'synthetic' } };
function response(value: unknown) {
  return { ok: true, status: 200, json: async () => ({ response: JSON.stringify(value), done: true, done_reason: 'stop',
    prompt_eval_count: 10, eval_count: 10 }), text: async () => JSON.stringify(value) };
}
beforeEach(() => { setTestContext({ contextLength: undefined }); fetchMock.mockReset(); vi.stubGlobal('fetch', withModelDiscovery(fetchMock)); });
afterEach(() => vi.unstubAllGlobals());
const summary = { statementDate: '2025-11-30', totalDue: 300, previousBalance: 0, minimumDue: 20, creditLimit: 10000,
      purchasesAndCharges: 300, paymentsReceived: 0 };
describe('PDF detached amount signs', () => {
  it('preserves independent signs, reward points and amounts after blank lines collapse', async () => {
    const purchase = '02/11/2025||Shop||+ 10||||C||304.00';
    const refund = '03/11/2025||Shop||-10||+||C||304.00';
    const input = `Statement\n\n\nDate||Description||Record||||||Amount\n${purchase}\n${refund}`;
    fetchMock.mockResolvedValueOnce(response(summary)).mockResolvedValueOnce(response({ transactions: [
      { ...row, description: 'Shop', amount: 304, sourceLine: 4 },
      { ...second, description: 'Shop', type: 'credit', amount: 304, sourceLine: 5 },
    ] }));
    const result = await processStatement(input, { ...options, statementType: 'credit_card' }, [{
      headerLineIndex: 3,
      dataRowLineIndexes: [4, 5],
      columns: [
        { headerText: 'Date', type: 'date' }, { headerText: 'Description', type: 'description' },
        { headerText: 'Record', type: 'unknown' }, { headerText: '', type: 'unknown' },
        { headerText: '', type: 'unknown' }, { headerText: 'Amount', type: 'amount' },
      ],
    }]);

    expect(result.success).toBe(true);
    expect(result.data?.rawText).toContain(purchase);
    expect(result.data?.rawText).toContain(refund);
    expect(result.data?.transactions.map(transaction => transaction.sourceLine)).toEqual([4, 5]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const summaryRequest = requestPrompt(JSON.parse(fetchMock.mock.calls[0][1].body));
    expect(summaryRequest).toContain(purchase);
    expect(summaryRequest).toContain(refund);
    const transactionRequest = requestPrompt(JSON.parse(fetchMock.mock.calls[1][1].body));
    expect(transactionRequest).toContain('4||[1] "02/11/2025"||[2] "Shop"||[3] "+ 10"||[4] ""||[5] "C"||[6] "304.00"');
    expect(transactionRequest).toContain('5||[1] "03/11/2025"||[2] "Shop"||[3] "-10"||[4] "+"||[5] "C"||[6] "304.00"');
  });
});
