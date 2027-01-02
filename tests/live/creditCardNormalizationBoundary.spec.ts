import { describe, it, expect } from 'vitest';
import { createOpenAIAdapter } from '@/lib/llm/openaiAdapter';
import { EXTRACTION_SYSTEM_PROMPT } from '@/lib/llm/prompts';
import { buildTransactionsPrompt, type TransactionsOutput } from '@/lib/parsers/extractTransactions';
import { formatCreditCardTransactionInput } from '@/lib/parsers/lineNumbering';
import { normalizeStatementWithLineMap } from '@/lib/parsers/normalization';
import { CC_TRANSACTIONS_SCHEMA } from '@/lib/parsers/prompts';
import { buildCategorizationPrompt, CATEGORIZATION_SYSTEM_PROMPT } from '@/lib/categorization/prompts';
import { buildCategorizationSchema, validateCategorizationBatchResponse } from '@/lib/categorization/batchContract';
import { SourceType } from '@/models/SourceType';
import type { StatementTableInfo } from '@/lib/parsers/extraction/extractionTypes';
import { getLiveLLMModel, getLiveLLMUrl, isLiveLLMAvailable, parseJsonFromResponse } from './helpers';

const describeLive = isLiveLLMAvailable() ? describe : describe.skip;
const fee = 'CONSOLIDATED FCY MARKUP FEE (Ref# VT000000000000000000024)';
const reference = 'IGST-VPS0000000000031-RATE 18.0 -29 (Ref# VT000000000000000000086)';

describeLive('CC normalization boundary — synthetic rows and holder controls', () => {
  it('keeps merchants and full references, excluding separate holder/summary rows', async () => {
    const rows = [
      ['INR credit card statement'],
      ['DATE & TIME', 'TRANSACTION DESCRIPTION', 'REWARDS', '', '', 'AMOUNT', 'PI'],
      ['', 'ALEX MORGAN', '', '', '', '', ''],
      ['2025-09-02 00:00', reference, '', '', 'C', '3.07', 'l'],
      ['2025-09-03 00:00', 'Global Value_Cash Back', '', '+', 'C', '8.53', 'l'],
      ['DATE & TIME', '', 'TRANSACTION DESCRIPTION', 'REWARDS', '', '', '', 'AMOUNT', 'PI'],
      ['2025-09-12 21:04', 'EMI', 'BakeryMetroCity', '', 'C', '', '', '14,897.00', 'l'],
      ['', '', 'JAMIE TAYLOR', '', '', '', '', '', ''],
      ['2025-09-18 10:00', '', 'TEST FRESH FRUITS AND TEST CITY', '', '', '', '', '123.45', 'l'],
      ['DATE & TIME', '', 'TRANSACTION DESCRIPTION', '', 'REWARDS', '', '', 'AMOUNT', 'PI'],
      ['2025-09-21 10:44', 'EMI', 'ABC EXAMPLES GROUP, INC. 0000000123', 'USD 48.25', '+ 140', 'C', '', '4,256.31', 'l'],
      ['2025-10-02 00:00', '', fee, '', '', '', 'C', '700.79', 'l'],
      ['', '', 'TRANSACTIONS', 'TOTAL AMOUNT', '', '', '', '', ''],
      ['Eligible for', 'EMI', '6', '39,723.70', '', '', '', 'CONVERT TO EMI', ''],
    ];
    const raw = rows.map(row => row.join('||')).join('\n');
    const normalized = normalizeStatementWithLineMap(raw);
    const tables: StatementTableInfo[] = [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12, 13]].map(indexes => ({
      headerLineIndex: normalized.lineMap[indexes[0]]!,
      dataRowLineIndexes: indexes.slice(1).map(index => normalized.lineMap[index]!),
      columns: rows[indexes[0]].map(headerText => ({ headerText, type: 'unknown' })),
    }));
    const input = formatCreditCardTransactionInput(normalized.text, tables);
    const response = await createOpenAIAdapter({ providerName: 'local live test' }).generate(
      getLiveLLMUrl(), getLiveLLMModel(), buildTransactionsPrompt(input, 'credit_card'), {
        temperature: 0, maxOutputTokens: 3000, systemPrompt: EXTRACTION_SYSTEM_PROMPT,
        responseFormat: 'json', responseSchema: CC_TRANSACTIONS_SCHEMA, schemaName: 'cc_transactions',
        signal: AbortSignal.timeout(180_000),
      });
    const result = parseJsonFromResponse(response.text) as TransactionsOutput;
    expect(response.finishReason).not.toBe('length');
    expect(result.transactions.map(({ sourceLine, description, amount, type }) => ({ sourceLine, description, amount, type }))).toEqual([
      { sourceLine: 4, description: reference, amount: 3.07, type: 'debit' },
      { sourceLine: 5, description: 'Global Value_Cash Back', amount: 8.53, type: 'credit' },
      { sourceLine: 7, description: 'BakeryMetroCity', amount: 14897, type: 'debit' },
      { sourceLine: 9, description: 'TEST FRESH FRUITS AND TEST CITY', amount: 123.45, type: 'debit' },
      { sourceLine: 11, description: 'ABC EXAMPLES GROUP, INC. 0000000123', amount: 4256.31, type: 'debit' },
      { sourceLine: 12, description: fee, amount: 700.79, type: 'debit' },
    ]);
  });

  it('classifies the correctly extracted FCY fee with a valid fee subtype', async () => {
    const batch = [{ id: 'fee-control', description: fee, amount: 700.79, type: 'debit' as const, sourceType: SourceType.CreditCard }];
    const response = await createOpenAIAdapter({ providerName: 'local live test' }).generate(
      getLiveLLMUrl(), getLiveLLMModel(), buildCategorizationPrompt(batch, 'credit_card'), {
        temperature: 0, maxOutputTokens: 1024, systemPrompt: CATEGORIZATION_SYSTEM_PROMPT,
        responseFormat: 'json', responseSchema: buildCategorizationSchema(batch), schemaName: 'categorization',
        signal: AbortSignal.timeout(180_000),
      });
    const result = [...validateCategorizationBatchResponse(response.text, batch).results.values()];
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ id: 'fee-control', category: 'fees' });
    expect(['charge', 'bank_charge'], response.text).toContain(result[0].transactionSubType);
  });
});
