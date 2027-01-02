import { describe, expect, it } from 'vitest';
import { processStatement } from '@/lib/parsers/pipeline';
import { attachVerificationToExtractionBundle } from '@/lib/services/statementVerificationService';
import { getLiveLLMModel, getLiveLLMUrl, isLiveLLMAvailable } from './helpers';

const describeLive = isLiveLLMAvailable() ? describe : describe.skip;

describeLive('credit card cash amounts through extraction and verification', () => {
  it.each(['+', '+ '])('separates a "%s" cash credit from signed points', async prefix => {
    const text = [
      'Example Bank Credit Card Statement INR ending 0001',
      'Statement date: 30 November 2025',
      'Statement period: 1 November 2025 to 30 November 2025',
      'Previous balance: 1000.00   Payments and credits: 1153.39',
      'Purchases and charges: 1149.00   Total due: 995.61',
      'Date||Description||Reward points||Amount INR',
      '15/11/2025||Cedar Books||+10||304.00',
      '16/11/2025||Cedar Books||-10||' + prefix + '304.00',
      '17/11/2025||Cashback credited||||' + prefix + '350.39',
      '18/11/2025||Example Market||||' + prefix + '499.00',
      '19/11/2025||River Cafe||||227.00',
      '20/11/2025||Garden Supplies||+12||618.00',
    ].join('\n');
    const result = await processStatement(text, { format: 'pdf', fileName: 'card.pdf', statementType: 'credit_card',
      defaultCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      llmConfig: { provider: 'lmstudio', baseUrl: getLiveLLMUrl(), model: getLiveLLMModel() } });
    expect(result.success, JSON.stringify(result.errors)).toBe(true);
    if (!result.data) throw new Error('Missing extraction bundle');
    const verified = attachVerificationToExtractionBundle(result.data);
    expect.soft(verified.transactions.map(t => [t.description, t.amount, t.type])).toEqual([
      ['Cedar Books', 304, 'debit'], ['Cedar Books', 304, 'credit'],
      ['Cashback credited', 350.39, 'credit'], ['Example Market', 499, 'credit'],
      ['River Cafe', 227, 'debit'], ['Garden Supplies', 618, 'debit'],
    ]);
    expect(verified.verificationReport?.ccAggregate?.transactionSums).toMatchObject({
      totalDebits: 1149, totalCredits: 1153.39, passed: true,
    });
  }, 300_000);
});
