import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runPreReviewPipeline } from '@/lib/pipelines/preReviewPipeline';
import { finalizeReviewImport } from '@/lib/pipelines/postReviewPipeline';
import { reviewSessionRepository } from '@/lib/review/reviewSessionRepository';
import { getExtractionFailures } from '@/lib/review/extractionFailures';
import { recheckReviewTotals } from '@/lib/review/recheckReviewTotals';
import { CategorizedBy } from '@/types';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useMerchantRuleStore } from '@/lib/store/merchantRuleStore';
import { extractionTransport } from '../helpers/extractionTransport';
import { pdfjsFixture } from '../helpers/pdfjsFixture';
import { setTestContext } from '../helpers/modelTransport';
vi.mock('pdfjs-dist', async () => {
  const { pdfjsFixture } = await import('../helpers/pdfjsFixture');
  return { GlobalWorkerOptions: {}, getDocument: () => pdfjsFixture.open() };
});
const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const rows = [
  { date: '2025-11-02', description: 'First merchant', amount: 100, type: 'debit', sourceLine: 1 },
  { date: '2025-11-03', description: 'Second merchant', amount: 200, type: 'debit', sourceLine: 2 },
];
beforeEach(() => {
  setTestContext({}); pdfjsFixture.waitForText = undefined;
  pdfjsFixture.text = '2025-11-02 First merchant 100.00\n2025-11-03 Second merchant 200.00';
  useTransactionStore.setState({ transactions: [], bankSummaries: [] }); useMerchantRuleStore.setState({ rules: [] });
});
afterEach(() => vi.unstubAllGlobals());
async function stage(omitted: boolean) {
  vi.stubGlobal('fetch', extractionTransport(omitted ? rows.slice(0, 1) : rows, omitted));
  return runPreReviewPipeline({ file: new File(['PDF.js text fixture'], 'synthetic.pdf'), provider: 'ollama', model: 'synthetic',
    baseUrl: 'http://localhost:11434', defaultCurrency: INR, statementType: 'bank' });
}
const dependencies = () => ({ addTransactions: useTransactionStore.getState().addTransactions, addBankSummary: useTransactionStore.getState().addBankSummary });
it('retains an actual parser omission through staging, edit, recheck and reload; finalization writes nothing', async () => {
  const session = await stage(true);
  expect(getExtractionFailures(session)).toHaveLength(1);
  const edited = session.transactions.map(row => row.cloneWith({ transactionSubType: 'purchase', category: 'shopping', categorizedBy: CategorizedBy.Manual, reviewReasons: [] }));
  reviewSessionRepository.save({ ...session, transactions: edited, verificationReport: recheckReviewTotals(session, edited) });
  const reloaded = reviewSessionRepository.load(); if (!reloaded) throw new Error('Review lost');
  expect(getExtractionFailures(reloaded)).toHaveLength(1); expect(reloaded.transactions).toHaveLength(1);
  await expect(finalizeReviewImport(reloaded.transactions, dependencies())).rejects.toThrow('Extraction incomplete');
  expect(useTransactionStore.getState().transactions).toEqual([]); expect(useTransactionStore.getState().bankSummaries).toEqual([]);
  expect(useMerchantRuleStore.getState().rules).toEqual([]); expect(reviewSessionRepository.load()).not.toBeNull();
});
it('commits exact corrected rows through real stores and does not inherit the earlier omission', async () => {
  await stage(true); reviewSessionRepository.clear();
  const session = await stage(false); expect(getExtractionFailures(session)).toEqual([]);
  const reviewed = session.transactions.map(row => row.cloneWith({ transactionSubType: 'purchase', category: 'shopping', categorizedBy: CategorizedBy.Manual, reviewReasons: [] }));
  expect((await finalizeReviewImport(reviewed, dependencies())).importedCount).toBe(2);
  expect(useTransactionStore.getState().transactions.map(row => [row.id, row.description, row.amount])).toEqual(reviewed.map(row => [row.id, row.description, row.amount]));
  expect(reviewSessionRepository.load()).toBeNull();
});
