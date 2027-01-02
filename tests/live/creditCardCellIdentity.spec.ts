import { describe, it, expect } from 'vitest';
import { createOpenAIAdapter } from '@/lib/llm/openaiAdapter';
import { EXTRACTION_SYSTEM_PROMPT } from '@/lib/llm/prompts';
import { buildTransactionsPrompt, type TransactionsOutput } from '@/lib/parsers/extractTransactions';
import { formatCreditCardTransactionInput } from '@/lib/parsers/lineNumbering';
import { CC_TRANSACTIONS_SCHEMA } from '@/lib/parsers/prompts';
import { verifiedEchoHeader } from '@/lib/parsers/chunkHeaderInjection';
import type { StatementTableInfo } from '@/lib/parsers/extraction/extractionTypes';
import { getLiveLLMModel, getLiveLLMUrl, isLiveLLMAvailable, parseJsonFromResponse } from './helpers';

const describeLive = isLiveLLMAvailable() ? describe : describe.skip;

// Synthetic references preserve the field widths of the reported layouts.
// The test targets cell identity, not interpretation of ambiguous numeric dates.
describeLive('credit-card explicit cell identity', () => {
  it('preserves merchants, references and genuine EMI descriptions across header layouts', async () => {
    const reference = 'IGST-VPS0000000000031-RATE 18.0 -29 (Ref# VT000000000000000000086)';
    const rows = [
      ['DATE & TIME', 'TRANSACTION DESCRIPTION', 'REWARDS', '', '', 'AMOUNT', 'PI'],
      ['02/09/2025 00:00', reference, '', '', 'C', '3.07', 'l'],
      ['03/09/2025 00:00', 'Global Value_Cash Back', '', '+', 'C', '8.53', 'l'],
      ['DATE & TIME', '', 'TRANSACTION DESCRIPTION', 'REWARDS', '', '', '', 'AMOUNT', 'PI'],
      ['12/09/2025 21:04', 'EMI', 'BakeryMetroCity', '', 'C', '', '', '14,897.00', 'l'],
      ['2025-09-18 10:00', 'EMI', 'ABC EXAMPLES GROUP, INC. 0000000123', '', 'C', '', '', '848.45', 'l'],
      ['2025-09-19 10:00', '', 'EMI repayment', '', 'C', '', '', '123.45', 'l'],
      ['2025-09-20 00:00', '', reference, '', 'C', '', '', '3.07', 'l'],
      ['DATE', 'NARRATION', '', 'AMOUNT'],
      ['2025-09-21', 'Other Merchant', 'EMI', '345.67'],
      ['2025-09-22', 'EMI', '', '456.78'],
    ];
    const source = rows.map(cells => cells.join('||')).join('\n');
    const tables: StatementTableInfo[] = [
      { headerLineIndex: 0, dataRowLineIndexes: [1, 2], columns: rows[0].map(headerText => ({ headerText, type: 'unknown' })) },
      { headerLineIndex: 3, dataRowLineIndexes: [4, 5, 6, 7], columns: rows[3].map(headerText => ({ headerText, type: 'unknown' })) },
      { headerLineIndex: 8, dataRowLineIndexes: [9, 10], columns: rows[8].map(headerText => ({ headerText, type: 'unknown' })) },
    ];
    const input = formatCreditCardTransactionInput(source, tables);
    const adapter = createOpenAIAdapter({ providerName: 'local live test' });
    const response = await adapter.generate(
      getLiveLLMUrl(), getLiveLLMModel(), buildTransactionsPrompt(input, 'credit_card'),
      {
        temperature: 0, maxOutputTokens: 3000,
        systemPrompt: EXTRACTION_SYSTEM_PROMPT, responseFormat: 'json',
        responseSchema: CC_TRANSACTIONS_SCHEMA, schemaName: 'cc_transactions',
        signal: AbortSignal.timeout(180_000),
      },
    );
    expect(response.finishReason).not.toBe('length');
    const result = parseJsonFromResponse(response.text) as TransactionsOutput;
    const fields = result.transactions.map(({ sourceLine, description, amount, type }) =>
      ({ sourceLine, description, amount, type }));
    expect(fields).toEqual([
      { sourceLine: 2, description: reference, amount: 3.07, type: 'debit' },
      { sourceLine: 3, description: 'Global Value_Cash Back', amount: 8.53, type: 'credit' },
      { sourceLine: 5, description: 'BakeryMetroCity', amount: 14897, type: 'debit' },
      { sourceLine: 6, description: 'ABC EXAMPLES GROUP, INC. 0000000123', amount: 848.45, type: 'debit' },
      { sourceLine: 7, description: 'EMI repayment', amount: 123.45, type: 'debit' },
      { sourceLine: 8, description: reference, amount: 3.07, type: 'debit' },
      { sourceLine: 10, description: 'Other Merchant', amount: 345.67, type: 'debit' },
      { sourceLine: 11, description: 'EMI', amount: 456.78, type: 'debit' },
    ]);
    expect(verifiedEchoHeader(result.tableHeader, input)).not.toBeNull();
  });
});
