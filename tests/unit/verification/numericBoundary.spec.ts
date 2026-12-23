import { afterEach, expect, it, vi } from 'vitest';
import { validateBankSummary, validateCCSummary, validateTransactions } from '@/lib/verification/validationEngine';
import { runWithRetry } from '@/lib/parsers/retryEngine';

const cardFields = ['totalDue', 'minimumDue', 'creditLimit', 'availableCredit', 'previousBalance',
  'paymentsReceived', 'purchasesAndCharges', 'interestCharged', 'lateFee', 'otherCharges', 'cashbackEarned'];
const bankFields = ['openingBalance', 'closingBalance'];
const transaction = { date: '2025-11-01', description: 'Synthetic purchase', amount: 852.58, type: 'debit' };

afterEach(() => vi.unstubAllGlobals());

it.each([Infinity, -Infinity, NaN])('rejects non-finite summary fields: %s', value => {
  for (const [validate, fields] of [[validateCCSummary, cardFields], [validateBankSummary, bankFields]] as const) {
    for (const field of fields) {
      const result = validate({ [field]: value });
      expect(result.valid, field).toBe(false);
      expect(result.errors).toContain(`summary.${field} must be a finite number`);
    }
  }
});

it('rejects overflow from valid JSON without coercing it to zero', () => {
  const input = JSON.parse('{"totalDue":1e309}');
  expect(input.totalDue).toBe(Infinity);
  expect(validateCCSummary(input).valid).toBe(false);
  expect(input.totalDue).toBe(Infinity);
});

it.each([null, undefined, [], 'summary', 42, true])('rejects malformed summary shapes: %s', value => {
  expect(validateCCSummary(value).valid).toBe(false);
  expect(validateBankSummary(value).valid).toBe(false);
});

it('preserves optional absence, zero, decimal amounts, large finite values and signed bank balances', () => {
  expect(validateCCSummary({ totalDue: null, minimumDue: 0, lateFee: 64.86, creditLimit: 1e12 }).valid).toBe(true);
  const bank = { openingBalance: -2000.25, closingBalance: 0 };
  expect(validateBankSummary(bank)).toMatchObject({ valid: true, data: bank });
  expect(validateTransactions([transaction])).toMatchObject({ valid: true, data: { transactions: [transaction] } });
});

it.each([Infinity, -Infinity, NaN, null, '852.58'])('rejects an unusable transaction amount: %s', amount => {
  const result = validateTransactions([{ ...transaction, amount }]);
  expect(result.valid).toBe(false);
  expect(result.errors.join(' ')).toContain('amount');
  expect(result.data?.transactions).toEqual([]);
});

it.each([Infinity, -Infinity, NaN, '9.65'])('rejects an unusable original amount: %s', originalAmount => {
  const result = validateTransactions([{ ...transaction, originalAmount }]);
  expect(result.valid).toBe(false);
  expect(result.errors.join(' ')).toContain('originalAmount');
});

it.each([null, undefined, [], 42, 'row', true])('reports malformed rows without losing their valid neighbours: %s', row => {
  const result = validateTransactions([row, transaction]);
  expect(result.valid).toBe(false);
  expect(result.errors).toContain('Transaction[0]: must be an object');
  expect(result.data?.transactions).toEqual([transaction]);
});

it('reports malformed descriptions instead of throwing during noise filtering', () => {
  expect(validateTransactions([{ ...transaction, description: { text: 'purchase' } }]).valid).toBe(false);
});

it('passes numeric validation feedback to the existing retry and accepts a corrected summary', async () => {
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(JSON.stringify({ response: '{"totalDue":1e309}', done: true })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ response: '{"totalDue":852.58}', done: true })));
  vi.stubGlobal('fetch', fetchMock);
  const result = await runWithRetry('{RAW_TEXT}', 'Synthetic statement', validateCCSummary, {
    maxRetries: 2, stage: 'cc_summary', responseSchema: { type: 'object' }, schemaName: 'synthetic_summary',
    llmConfig: { provider: 'ollama', baseUrl: 'http://localhost:11434', model: 'test-model' },
  });
  expect(result).toMatchObject({ success: true, attempts: 2, data: { totalDue: 852.58 } });
  expect(fetchMock.mock.calls[1]?.[1]?.body).toContain('summary.totalDue must be a finite number');
});
