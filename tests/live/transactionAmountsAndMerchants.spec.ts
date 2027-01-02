import { describe, expect, it } from 'vitest';
import { createOpenAIAdapter } from '@/lib/llm/openaiAdapter';
import { EXTRACTION_SYSTEM_PROMPT } from '@/lib/llm/prompts';
import { buildTransactionsPrompt, type TransactionsOutput } from '@/lib/parsers/extractTransactions';
import { CC_TRANSACTIONS_SCHEMA, BANK_TRANSACTIONS_SCHEMA } from '@/lib/parsers/prompts';
import { formatCreditCardTransactionInput } from '@/lib/parsers/lineNumbering';
import { identifyStatementDateOrder } from '@/lib/parsers/dateParser';
import { validateTransactions } from '@/lib/verification/validationEngine';
import { getLiveLLMModel, getLiveLLMUrl, isLiveLLMAvailable, parseJsonFromResponse } from './helpers';

const describeLive = isLiveLLMAvailable() ? describe : describe.skip;

describeLive('production numeric precision', () => {
  it.each([
    { source: 'bank', format: 'decimal point', amounts: ['0.90', '117.30', '90', '1,234.56', '1,23,456.78'], expected: [0.9, 117.3, 90, 1234.56, 123456.78] },
    { source: 'credit_card', format: 'decimal point', amounts: ['0.90', '117.30', '90', '1,234.56', '1,23,456.78'], expected: [0.9, 117.3, 90, 1234.56, 123456.78] },
    { source: 'bank', format: 'decimal comma', amounts: ['0,90', '117,30', '90', '1.234,56'], expected: [0.9, 117.3, 90, 1234.56] },
    { source: 'credit_card', format: 'decimal comma', amounts: ['0,90', '117,30', '90', '1.234,56'], expected: [0.9, 117.3, 90, 1234.56] },
  ] as const)('$source preserves fractional and integer values with $format input', async ({ source, amounts, expected }) => {
    const text = ['Date||Description||Debit||Credit', ...amounts.map((amount, index) =>
      `15/07/2025||Example merchant ${index + 1}||${amount}||`)].join('\n');
    const input = source === 'credit_card' ? formatCreditCardTransactionInput(text)
      : text.split('\n').map((line, index) => `${index + 1}||${line}`).join('\n');
    const response = await createOpenAIAdapter({ providerName: 'local live test' }).generate(
      getLiveLLMUrl(), getLiveLLMModel(), buildTransactionsPrompt(input, source, null, identifyStatementDateOrder(text)), {
        temperature: 0, maxOutputTokens: 2500, systemPrompt: EXTRACTION_SYSTEM_PROMPT,
        responseFormat: 'json', responseSchema: source === 'bank' ? BANK_TRANSACTIONS_SCHEMA : CC_TRANSACTIONS_SCHEMA,
        schemaName: source === 'bank' ? 'bank_transactions' : 'cc_transactions', signal: AbortSignal.timeout(180_000),
      });
    expect(response.finishReason).not.toBe('length');
    const validated = validateTransactions(parseJsonFromResponse(response.text));
    expect(validated.errors).toEqual([]);
    expect(validated.valid).toBe(true);
    expect(validated.data?.transactions.map(row => [row.description, row.amount])).toEqual(
      expected.map((amount, index) => [`Example merchant ${index + 1}`, amount]));
  });
});


describeLive('production transaction eligibility without a named merchant', () => {
  it.each(['bank', 'credit_card'] as const)('%s retains generic fees and taxes but excludes summaries and headers', async (source) => {
    const text = [
      'DATE||DESCRIPTION||AMOUNT',
      '2025-09-03||SERVICE CHARGE||25.00',
      '2025-09-04||TAX ON SERVICE CHARGE||4.50',
      '2025-09-05||CEDAR BOOKSHOP||120.00',
      'STATEMENT SUMMARY',
      'Statement date: 2025-09-30',
      'Total amount due: 149.50',
      'Reward points summary: 120',
      'Payment due date: 2025-10-20',
      'Bank contact information: 1800 000 000',
    ].join('\n');
    const input = source === 'credit_card'
      ? formatCreditCardTransactionInput(text)
      : text.split('\n').map((line, index) => `${index + 1}||${line}`).join('\n');
    const adapter = createOpenAIAdapter({ providerName: 'local live test' });
    const response = await adapter.generate(getLiveLLMUrl(), getLiveLLMModel(), buildTransactionsPrompt(input, source, null, identifyStatementDateOrder(text)), {
      temperature: 0, maxOutputTokens: 2500, systemPrompt: EXTRACTION_SYSTEM_PROMPT,
      responseFormat: 'json', responseSchema: source === 'credit_card' ? CC_TRANSACTIONS_SCHEMA : BANK_TRANSACTIONS_SCHEMA,
      schemaName: source === 'credit_card' ? 'cc_transactions' : 'bank_transactions',
      signal: AbortSignal.timeout(180_000),
    });
    expect(response.finishReason).not.toBe('length');
    const result = parseJsonFromResponse(response.text) as TransactionsOutput;
    expect(validateTransactions(result).errors).toEqual([]);
    expect(result.transactions.map(row => row.sourceLine)).toEqual([2, 3, 4]);
    expect(result.transactions.map(({ date, description, amount, type, merchant }) => ({ date, description, amount, type, merchant }))).toEqual([
      { date: '2025-09-03', description: 'SERVICE CHARGE', amount: 25, type: 'debit', merchant: null },
      { date: '2025-09-04', description: 'TAX ON SERVICE CHARGE', amount: 4.5, type: 'debit', merchant: null },
      { date: '2025-09-05', description: 'CEDAR BOOKSHOP', amount: 120, type: 'debit', merchant: 'CEDAR BOOKSHOP' },
    ]);
  });
});
