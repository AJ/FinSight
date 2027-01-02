import { describe, expect, it } from 'vitest';
import { createOpenAIAdapter } from '@/lib/llm/openaiAdapter';
import { EXTRACTION_SYSTEM_PROMPT } from '@/lib/llm/prompts';
import { buildTransactionsPrompt, type TransactionsOutput } from '@/lib/parsers/extractTransactions';
import { CC_TRANSACTIONS_SCHEMA } from '@/lib/parsers/prompts';
import { getLiveLLMModel, getLiveLLMUrl, isLiveLLMAvailable, parseJsonFromResponse } from './helpers';

// Synthetic replay retaining the source positions and charge amounts.
const sav = 'ABC EXAMPLES GROUP, INC. 0000000123';
const rows = [
  ['DATE & TIME', '', 'TRANSACTION DESCRIPTION', '', 'REWARDS', '', 'AMOUNT', 'PI'],
  ['03/09/2025 10:39', '', 'ALEX TESTS ' + sav, '$9.65', '+ 25', '', '851.26', 'l'],
  ['03/09/2025 10:44', 'EMI', sav, '$48.25', '+ 140', 'C', '4,256.31', 'l'],
  ['03/09/2025 10:38', '', sav, '$9.65', '+ 25', '', '851.26', 'l'],
  ['03/09/2025 10:41', '', sav, '$9.65', '+ 25', '', '851.26', 'l'],
  ['03/09/2025 10:39', '', sav, '$9.65', '+ 25', '', '851.26', 'l'],
  ['03/09/2025 10:40', '', sav, '$9.65', '+ 25', '', '851.26', 'l'],
  ['06/09/2025 13:07', 'EMI', 'EXAMPLECO.COM* TESTAAEXAMPLECO.', '$57.19', '+ 165', 'C', '5,046.46', 'l'],
  ['16/09/2025 22:25', '', sav, '$19.30', '+ 55', 'C', '1,704.33', 'l'],
  ['18/09/2025 20:47', '', sav, '$9.65', '+ 25', '', '848.45', 'l'],
  ['18/09/2025 20:46', '', sav, '$9.65', '+ 25', '', '848.45', 'l'],
  ['18/09/2025 20:47', '', sav, '$9.65', '+ 25', '', '848.45', 'l'],
  ['18/09/2025 20:39', '', sav, '$9.65', '+ 25', '', '848.45', 'l'],
  ['21/09/2025 10:16', 'EMI', 'EXAMPLECO.COM* TEST01EXAMPLECO.', '$106.21', '+ 310', 'C', '9,383.67', 'l'],
  ['30/09/2025 14:22', '', sav, '$9.65', '+ 25', '', '857.01', 'l'],
  ['30/09/2025 14:21', 'EMI', sav, '$38.60', '+ 110', 'C', '3,428.03', 'l'],
  ['01/10/2025 14:19', 'EMI', 'EXAMPLECO.COM* TEST02EXAMPLECO.', '$30.54', '+ 90', 'C', '2,712.23', 'l'],
  ['02/10/2025 00:00', '', 'CONSOLIDATED FCY MARKUP FEE (Ref# VT000000000000000000024)', '', '', '', '700.79', 'l'],
  ['*Transaction time captured in IST Zone.', '', '', '', '', '', '', ''],
  ['', '', 'TRANSACTIONS', 'TOTAL AMOUNT', '', '', '', ''],
  ['Eligible for', 'EMI', '', '', '', '', 'CONVERT TO EMI', ''],
  ['', '', '6', '39,723.70', '', '', '', ''],
];

(isLiveLLMAvailable() ? describe : describe.skip)('international rewards direction replay', () => {
  it.each([true, false])('preserves unsigned debit directions with rewards=%s', async rewards => {
    const input = rows.map((row, index) => `${107 + index}||` + row.map((cell, column) =>
      `[${column + 1}] ${JSON.stringify(!rewards && index > 0 && column === 4 ? '' : cell)}`).join('||')).join('\n');
    const response = await createOpenAIAdapter({ providerName: 'local live test' }).generate(
      getLiveLLMUrl(), getLiveLLMModel(), buildTransactionsPrompt(input, 'credit_card'), {
        temperature: 0, maxOutputTokens: 5000, systemPrompt: EXTRACTION_SYSTEM_PROMPT,
        responseFormat: 'json', responseSchema: CC_TRANSACTIONS_SCHEMA, schemaName: 'cc_transactions',
        signal: AbortSignal.timeout(240_000),
      });
    expect(response.finishReason).not.toBe('length');
    const result = parseJsonFromResponse(response.text) as TransactionsOutput;

    expect(result.transactions).toHaveLength(17);
    result.transactions.forEach((row, index) => expect.soft(row).toMatchObject({
      sourceLine: 108 + index, type: 'debit', amount: Number(rows[index + 1][6].replaceAll(',', '')),
    }));
  });
});
