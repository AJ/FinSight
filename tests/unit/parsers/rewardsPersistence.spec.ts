import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { processStatement } from '@/lib/parsers/pipeline';
import { reviewSessionRepository } from '@/lib/review/reviewSessionRepository';
import { finalizeReviewImport } from '@/lib/pipelines/postReviewPipeline';
import { attachVerificationToExtractionBundle } from '@/lib/services/statementVerificationService';
import { recheckReviewTotals, reviewWarningsAfterTotalsRecheck } from '@/lib/review/recheckReviewTotals';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { useMerchantRuleStore } from '@/lib/store/merchantRuleStore';
import { CategorizedBy } from '@/types';
import { setTestContext, withModelDiscovery } from '../helpers/modelTransport';
import '@/lib/categorization/categories';

const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const summary = { cardIssuer: 'Example Bank', cardLastFour: '0001', totalDue: 100,
  previousBalance: 0, purchasesAndCharges: 100, paymentsReceived: 0, statementDate: '2025-11-30' };
const postingText = 'Example Bank Credit Card Statement\n10/11/2025 Grocery purchase 100.00';
const rewardsText = postingText + '\nReward Points Summary';
const transactionOutput = { transactions: [{ date: '2025-11-10', description: 'Grocery purchase', amount: 100, type: 'debit', sourceLine: 2 }] };
const options = { statementType: 'credit_card' as const, format: 'pdf' as const, fileName: 'rewards.pdf', defaultCurrency: INR,
  llmConfig: { provider: 'ollama' as const, baseUrl: 'http://localhost:11434', model: 'llama3' } };
let prompts: string[] = [];

function responses(values: unknown[]) {
  const queue = values.map(value => JSON.stringify(value));
  vi.stubGlobal('fetch', withModelDiscovery(async (_input, init) => {
    if (typeof init?.body !== 'string') throw new Error('Expected actual generation JSON');
    const body: unknown = JSON.parse(init.body);
    if (!body || typeof body !== 'object' || !('prompt' in body) || typeof body.prompt !== 'string') throw new Error('Expected generation prompt');
    prompts.push(body.prompt);
    const response = queue.shift();
    if (response === undefined) throw new Error('Unexpected generation beyond controlled responses');
    return Response.json({ response, prompt_eval_count: 10, eval_count: 20 });
  }));
}

beforeEach(() => {
  prompts = []; sessionStorage.clear(); localStorage.clear();
  useTransactionStore.setState({ transactions: [], bankSummaries: [] });
  useCreditCardStore.setState({ statements: [] }); useMerchantRuleStore.setState({ rules: [] });
  setTestContext({ contextLength: undefined });
});
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllTimers(); vi.useRealTimers(); });

describe('Credit-card rewards import and persistence', () => {
  it('carries dedicated cashback and points into the existing summary and saved statement', async () => {
    const changes = [{ label: 'Adjusted/Lapsed', points: 50 }];
    const expiry = [{ label: 'In 30 days', points: 100, date: null, days: 30, basis: 'in' },
      { label: 'Within 60 days', points: 200, date: null, days: 60, basis: 'within' }];
    responses([summary, transactionOutput, { cashback: 12.5, rewardPoints: { opening: 1000, earned: 200, redeemed: 0, closing: 1200, changes, expiry } }]);
    const result = await processStatement(rewardsText, options);
    expect(result.success).toBe(true);
    expect(result.data?.statementSummary).toMatchObject({ cashbackEarned: 12.5,
      rewardPoints: { opening: 1000, earned: 200, redeemed: 0, closing: 1200, changes, expiry } });
    if (!result.data) throw new Error('Expected extraction bundle');
    const bundle = attachVerificationToExtractionBundle(result.data);
    const reviewed = bundle.transactions.map(row => row.cloneWith({ category: 'groceries', transactionSubType: 'purchase',
      categorizedBy: CategorizedBy.Manual, reviewReasons: [] }));
    reviewSessionRepository.save({ transactions: reviewed, currency: INR, format: 'pdf', statementType: 'credit_card',
      fileName: bundle.fileName, parseDate: bundle.parseDate, statementSummary: bundle.statementSummary,
      verificationReport: bundle.verificationReport, warnings: bundle.warnings });
    const restored = reviewSessionRepository.load();
    if (!restored) throw new Error('Expected restored review');
    expect(restored.statementSummary).toMatchObject({ cashbackEarned: 12.5, rewardPoints: { closing: 1200, changes, expiry } });
    const rechecked = recheckReviewTotals(restored, reviewed);
    if (rechecked) reviewSessionRepository.save({ ...restored, verificationReport: rechecked,
      warnings: reviewWarningsAfterTotalsRecheck(restored, rechecked) });
    vi.useFakeTimers();
    await finalizeReviewImport(reviewed, { addTransactions: useTransactionStore.getState().addTransactions,
      addCreditCardStatement: useCreditCardStore.getState().addStatement });
    await useCreditCardStore.persist.rehydrate();
    expect(useCreditCardStore.getState().statements[0]).toMatchObject({ cashbackEarned: 12.5,
      rewardPoints: { openingBalance: 1000, earned: 200, redeemed: 0, closingBalance: 1200, changes, expiry } });
    expect(useTransactionStore.getState().transactions[0]).toMatchObject({ description: 'Grocery purchase', amount: 100, type: 'debit' });
    expect(useTransactionStore.getState().transactions).toHaveLength(1);
  });

  it('prefers known dedicated zero values, warns on conflicts, and retains nonconflicting summary fields', async () => {
    responses([{ ...summary, cashbackEarned: 50, rewardPoints: { opening: 100, earned: 20, redeemed: null, closing: 120 } },
      transactionOutput, { cashback: 0, rewardPoints: { opening: null, earned: 0, redeemed: 0, closing: 100 } }]);
    const result = await processStatement(rewardsText, options);
    expect(result.success).toBe(true);
    expect(result.data?.statementSummary).toMatchObject({ cashbackEarned: 0,
      rewardPoints: { opening: 100, earned: 0, redeemed: 0, closing: 100 } });
    expect(result.data?.warnings.some(warning => /Rewards extraction.*differ|Rewards extraction.*disagree/i.test(warning))).toBe(true);
  });

  it('retains known summary values when dedicated fields are unknown', async () => {
    responses([{ ...summary, cashbackEarned: 0, rewardPoints: { earned: 5, closing: 5 } }, transactionOutput,
      { cashback: null, rewardPoints: { opening: null, earned: null, redeemed: null, closing: null } }]);
    const result = await processStatement(rewardsText, options);
    expect(result.data?.statementSummary).toMatchObject({ cashbackEarned: 0, rewardPoints: { earned: 5, closing: 5 } });
    expect(result.data?.warnings.some(warning => /Rewards extraction.*differ|Rewards extraction.*disagree/i.test(warning))).toBe(false);
  });

  it('retries malformed rewards instead of accepting the wrong runtime type', async () => {
    responses([summary, transactionOutput, { cashback: '12.5', rewardPoints: { earned: {} } },
      { cashback: 12.5, rewardPoints: { earned: 10, closing: 10 } }]);
    const result = await processStatement(rewardsText, options);
    expect(result.success).toBe(true);
    expect(prompts).toHaveLength(4);
    expect(prompts[3]).toMatch(/cashback.*finite number/);
    expect(result.data?.statementSummary).toMatchObject({ cashbackEarned: 12.5, rewardPoints: { earned: 10, closing: 10 } });
  });

  it('discards exhausted invalid rewards, retains valid summary rewards, and allows transaction import', async () => {
    const malformed = { cashback: {}, rewardPoints: 'invalid' };
    responses([{ ...summary, cashbackEarned: 5 }, transactionOutput, malformed, malformed, malformed]);
    const result = await processStatement(rewardsText, options);
    expect(result.success).toBe(true);
    expect(result.data?.statementSummary).toMatchObject({ cashbackEarned: 5, rewardPoints: null });
    expect(result.data?.transactions).toHaveLength(1);
    expect(result.data?.warnings.some(warning => warning.startsWith('Rewards extraction'))).toBe(true);
  });

  it('does not manufacture zero rewards when no rewards section or values exist', async () => {
    responses([summary, transactionOutput]);
    const result = await processStatement(postingText, options);
    expect(result.success).toBe(true);
    expect(result.data?.statementSummary).toMatchObject({ cashbackEarned: null, rewardPoints: null });
    expect(prompts).toHaveLength(2);
  });
});
