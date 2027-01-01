import { describe, expect, it } from 'vitest';
import { createOpenAIAdapter } from '@/lib/llm/openaiAdapter';
import { EXTRACTION_SYSTEM_PROMPT } from '@/lib/llm/prompts';
import { buildTransactionsPrompt } from '@/lib/parsers/extractTransactions';
import { CC_TRANSACTIONS_SCHEMA, BANK_TRANSACTIONS_SCHEMA } from '@/lib/parsers/prompts';
import { formatCreditCardTransactionInput } from '@/lib/parsers/lineNumbering';
import { identifyStatementDateOrder } from '@/lib/parsers/dateParser';
import { validateTransactions } from '@/lib/verification/validationEngine';
import { processStatement } from '@/lib/parsers/pipeline';
import { attachVerificationToExtractionBundle } from '@/lib/services/statementVerificationService';
import { applyVerificationReviewReasons } from '@/lib/review/reviewReasons';
import { calendarDateKey } from '@/lib/dateFormatter';
import { getLiveLLMModel, getLiveLLMUrl, isLiveLLMAvailable, parseJsonFromResponse } from './helpers';

const describeLive = isLiveLLMAvailable() ? describe : describe.skip;

describeLive('production statement-wide date guidance', () => {
  async function extract(chunk: string, fullSource: string, source: 'bank' | 'credit_card') {
    const input = source === 'credit_card' ? formatCreditCardTransactionInput(chunk)
      : chunk.split('\n').map((line, index) => `${index + 1}||${line}`).join('\n');
    const response = await createOpenAIAdapter({ providerName: 'local live test' }).generate(
      getLiveLLMUrl(), getLiveLLMModel(), buildTransactionsPrompt(input, source, null, identifyStatementDateOrder(fullSource)), {
        temperature: 0, maxOutputTokens: 2000, systemPrompt: EXTRACTION_SYSTEM_PROMPT,
        responseFormat: 'json', responseSchema: source === 'bank' ? BANK_TRANSACTIONS_SCHEMA : CC_TRANSACTIONS_SCHEMA,
        schemaName: source === 'bank' ? 'bank_transactions' : 'cc_transactions', signal: AbortSignal.timeout(180_000),
      });
    expect(response.finishReason).not.toBe('length');
    const parsed: unknown = parseJsonFromResponse(response.text);
    const validated = validateTransactions(parsed);
    expect(validated.errors).toEqual([]);
    expect(validated.valid).toBe(true);
    return { parsed, rows: validated.data?.transactions };
  }

  it('normalizes the supplied July pattern including early ambiguous dates', async () => {
    const text = [
      'Date||Transaction Description||Amount',
      '04/07/2025||Global Value_Cash Back||117.30 Cr',
      '04/07/2025 15:31:58||PRIME ABGB PVT LTD Mumbai||2,194.00',
      '10/07/2025||IGST charge reference A||26.43',
      '15/07/2025||IGST charge reference B||0.90',
    ].join('\n');
    const result = await extract(text, text, 'credit_card');
    expect(result.rows?.map(row => [row.description, row.date])).toEqual([
      ['Global Value_Cash Back', '2025-07-04'], ['PRIME ABGB PVT LTD Mumbai', '2025-07-04'],
      ['IGST charge reference A', '2025-07-10'], ['IGST charge reference B', '2025-07-15'],
    ]);
  });

  it.each([
    { source: 'bank', decisive: '15/07/2025', expected: '2025-07-04' },
    { source: 'credit_card', decisive: '15/07/2025', expected: '2025-07-04' },
    { source: 'bank', decisive: '07/15/2025', expected: '2025-04-07' },
    { source: 'credit_card', decisive: '07/15/2025', expected: '2025-04-07' },
  ] as const)('$source uses $decisive evidence absent from the current chunk', async ({ source, decisive, expected }) => {
    const chunk = 'Date||Description||Amount\n04/07/2025||Example merchant||12.00';
    const result = await extract(chunk, `${chunk}\n${decisive}||Later merchant||20.00`, source);
    expect(result.rows?.map(row => [row.description, row.date])).toEqual([['Example merchant', expected]]);
  });

  it.each([
    { source: 'bank', decisive: '15.07.2025', expected: '2025-07-04' },
    { source: 'bank', decisive: '07.15.2025', expected: '2025-04-07' },
    { source: 'credit_card', decisive: '15.07.2025', expected: '2025-07-04' },
    { source: 'credit_card', decisive: '07.15.2025', expected: '2025-04-07' },
  ] as const)('$source reads dotted dates using $decisive outside this chunk', async ({ source, decisive, expected }) => {
    const chunk = 'Date||Description||Amount\n04.07.2025||River Cafe||12.00';
    const result = await extract(chunk, chunk + '\n' + decisive + '||Later merchant||20.00', source);
    expect(result.rows?.map(row => [row.description, row.date, row.sourceDateText, row.amount]))
      .toEqual([['River Cafe', expected, '04.07.2025', 12]]);
  });

  it.each(['bank', 'credit_card'] as const)('%s retains ambiguous dates with a soft flag rather than silently treating them as established', async source => {
    const text = 'US Bank USD\nDate||Description||Amount\n04/07/2025||Example merchant||12.00';
    const result = await processStatement(text, { format: 'pdf', fileName: 'ambiguous-dates.pdf', statementType: source,
      defaultCurrency: { code: 'USD', symbol: '$', name: 'US Dollar' },
      llmConfig: { provider: 'lmstudio', baseUrl: getLiveLLMUrl(), model: getLiveLLMModel() } });
    expect(result.success, JSON.stringify(result.errors)).toBe(true);
    expect(result.data?.transactions).toHaveLength(1);
    if (!result.data) throw new Error('Expected an extraction bundle');
    // The Review flag is assigned after verification, not by extraction.
    const verified = attachVerificationToExtractionBundle(result.data);
    const [row] = applyVerificationReviewReasons(verified.transactions, verified.verificationReport, verified);
    expect(row.reviewReasons).toContain('date_interpretation_uncertain');
    expect(['2025-07-04', '2025-04-07']).toContain(calendarDateKey(row.date));
    expect(result.data?.transactions[0].sourceDateText).toBe('04/07/2025');
    expect(result.data?.sourceMetadata?.extractionFailures).toEqual([]);
  });
});
