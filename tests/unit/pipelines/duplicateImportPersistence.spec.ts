// Real extraction, review repository, finalization and transaction persistence.
// Only the external LLM network boundary is unavailable; no app/user storage.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runPreReviewPipeline } from '@/lib/pipelines/preReviewPipeline';
import { finalizeReviewImport } from '@/lib/pipelines/postReviewPipeline';
import { reviewSessionRepository } from '@/lib/review/reviewSessionRepository';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useMerchantRuleStore } from '@/lib/store/merchantRuleStore';
import { CategorizedBy } from '@/types';
import '@/lib/categorization/categories';

const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
beforeEach(() => {
  sessionStorage.clear();
  useTransactionStore.setState({ transactions: [], bankSummaries: [] });
  useMerchantRuleStore.setState({ rules: [] });
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Synthetic offline LLM')));
});
afterEach(() => { vi.unstubAllGlobals(); });

it.each([true, false, undefined])('review restoration and finalization honor duplicate permission %s', async isDuplicateImport => {
  const session = await runPreReviewPipeline({
    file: new File(['Date,Description,Amount,Type\n20/10/2025,Example grocery,250,debit'], 'example.csv', { type: 'text/csv' }),
    provider: 'ollama', baseUrl: 'http://localhost:11434', model: 'synthetic-model',
    defaultCurrency: INR, statementType: 'bank', sourceFileHash: 'SYNTHETIC-HASH', isDuplicateImport,
  });
  expect(session.transactions).toHaveLength(1);
  const reloaded = reviewSessionRepository.load();
  expect(reloaded?.sourceMetadata).toMatchObject({ sourceFileHash: 'SYNTHETIC-HASH' });
  if (isDuplicateImport === undefined) {
    expect(reloaded?.sourceMetadata).not.toHaveProperty('isDuplicateImport');
  } else {
    expect(reloaded?.sourceMetadata?.isDuplicateImport).toBe(isDuplicateImport);
  }
  expect(reloaded?.sourceMetadata).not.toHaveProperty('password');
  expect(reloaded?.sourceMetadata).not.toHaveProperty('file');
  if (!reloaded) throw new Error('Expected real staged session');
  // Model-offline fallback still needs review; model the user's valid correction.
  const row = reloaded.transactions[0].cloneWith({
    category: 'groceries', transactionSubType: 'purchase',
    categorizedBy: CategorizedBy.Manual, reviewReasons: [],
  });
  const existing = row.cloneWith({ id: 'existing-row', category: 'shopping', sourceFileHash: 'SYNTHETIC-HASH' });
  const unrelated = row.cloneWith({ id: 'other-row', description: 'Unrelated saved grocery', amount: 375, sourceFileHash: 'OTHER-HASH' });
  const { addTransactions } = useTransactionStore.getState();
  addTransactions([existing, unrelated]);
  const result = await finalizeReviewImport([row], { addTransactions });
  expect(result.importedCount).toBe(isDuplicateImport ? 1 : 0);
  expect(result.skippedCount).toBe(isDuplicateImport ? 0 : 1);
  if (!isDuplicateImport) {
    expect(result.learnedRuleUpdates).toBe(0);
    expect(useMerchantRuleStore.getState().rules).toEqual([]);
  }
  expect(reviewSessionRepository.load()).toBeNull();
  await useTransactionStore.persist.rehydrate();
  const saved = useTransactionStore.getState().transactions;
  const financialRows = saved.map(({ id, date, description, amount, type, category, sourceFileHash }) => (
    { id, date: date.toISOString(), description, amount, type, category: category.id, sourceFileHash }
  ));
  const expectedPostings = [
    { id: 'existing-row', date: existing.date.toISOString(), description: 'Example grocery', amount: 250,
      type: 'debit', category: 'shopping', sourceFileHash: 'SYNTHETIC-HASH' },
    { id: 'other-row', date: unrelated.date.toISOString(), description: 'Unrelated saved grocery', amount: 375,
      type: 'debit', category: 'groceries', sourceFileHash: 'OTHER-HASH' },
  ];
  if (isDuplicateImport) {
    expectedPostings.push({ id: row.id, date: row.date.toISOString(), description: 'Example grocery', amount: 250,
      type: 'debit', category: 'groceries', sourceFileHash: 'SYNTHETIC-HASH' });
  }
  expect(financialRows).toEqual(expectedPostings);
});
