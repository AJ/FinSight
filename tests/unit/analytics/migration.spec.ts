import { describe, it, expect } from 'vitest';
import { migrateTransactionCategories } from '@/lib/analytics/migration';
import { Transaction } from '@/models/Transaction';
import { TransactionType, SourceType, CategorizedBy } from '@/types';
import { computeFlowMetrics } from '@/lib/analytics';
import { savedEditOf } from '@tests/unit/savedEditOf';
import { buildSavedTransactionEdit } from '@/lib/services/transactionEdit';
import { buildReviewFlagChange } from '@/lib/review/reviewReasons';
import { applyCategorizationResults } from '@/lib/categorization/aiCategorizer';

const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const period = { start: new Date(2025, 10, 1), end: new Date(2025, 10, 30, 23, 59, 59, 999) };
const restore = (overrides: Partial<Parameters<typeof Transaction.fromJSON>[0]> = {}) => Transaction.fromJSON({
  id: 'old', date: '2025-11-10T00:00:00.000Z', description: 'Synthetic saved receipt', amount: 10000,
  type: TransactionType.Credit, sourceType: SourceType.Bank, category: 'income',
  transactionSubType: 'deposit', localCurrency: INR, isInternational: false, reviewReasons: [], ...overrides,
});

describe('contextual saved-classification restoration', () => {
  it.each(['income', 'salary'])('preserves explicit %s earnings on a legacy Deposit', category => {
    const row = restore({ category });
    expect(row.transactionSubType).toBe('income');
    expect(row.category.id).toBe('income');
    expect(computeFlowMetrics([row], period)).toMatchObject({ income: 10000, inflow: 10000, spend: 0 });
    expect(row.legacyClassification).toEqual({ subtype: 'deposit', category, unresolved: false });
    expect(row.reviewReasons).toEqual([]);
  });

  it.each(['deposit', 'transfer', 'transfer_in'])('uses explicit earnings evidence for an old %s credit', subtype => {
    expect(restore({ transactionSubType: subtype }).transactionSubType).toBe('income');
  });

  it('recovers missing Interest category from subtype, not description', () => {
    const row = restore({ amount: 200, category: '', transactionSubType: 'interest', description: 'Quarterly account credit' });
    expect(row.category.id).toBe('interest');
    expect(row.transactionSubType).toBe('interest');
    expect(computeFlowMetrics([row], period)).toMatchObject({ income: 200, inflow: 200, spend: 0 });
  });

  it.each(['', 'other', 'transfer', 'loans'])('does not guess the purpose or ownership of Deposit / %s', category => {
    const row = restore({ category, amount: 700, description: 'SALARY CC PAYMENT LOAN REPAYMENT' });
    expect(row.transactionSubType).toBeUndefined();
    expect(row.reviewReasons).toContain('classification_unresolved');
    expect(row.legacyClassification).toEqual({ subtype: 'deposit', ...(category ? { category } : {}), unresolved: true });
    expect(computeFlowMetrics([row], period)).toMatchObject({ inflow: 700, income: 0, spend: 0, cardCashback: 0 });
    expect(() => buildReviewFlagChange(row, true)).toThrow('Correct this transaction');
  });

  it('keeps an unclassified receipt stable through serialization, cloning and reload', () => {
    const first = restore({ category: 'other', amount: 700 });
    const stored = first.toJSON();
    expect(first.cloneWith({}).toJSON()).toEqual(stored);
    expect(Transaction.fromJSON(stored).toJSON()).toEqual(stored);
    expect(Transaction.fromJSON(Transaction.fromJSON(stored).toJSON()).toJSON()).toEqual(stored);
    expect(stored.transactionSubType).toBeUndefined();
  });

  it('a missing old bank-credit subtype remains a receipt without inventing income', () => {
    const migrated = migrateTransactionCategories({ category: 'other', sourceType: 'bank', type: 'credit' }, { fromStorage: true });
    const row = restore({ category: migrated.categoryId, transactionSubType: migrated.transactionSubType,
      legacyClassification: migrated.legacyClassification });
    expect(row.transactionSubType).toBeUndefined();
    expect(computeFlowMetrics([row], period)).toMatchObject({ inflow: 10000, income: 0 });
    expect(row.reviewReasons).toContain('classification_unresolved');
  });

  it('does not turn temporary pre-classification bank credits into unresolved legacy records', () => {
    const working = restore({ category: 'other', transactionSubType: undefined });
    expect(working.legacyClassification).toBeUndefined();
    expect(working.reviewReasons).toContain('subtype_inferred');
    const [classified] = applyCategorizationResults([working], [{ id: working.id, category: 'income',
      transactionSubType: 'income', confidence: 0.95, source: 'ai', classificationStatus: 'resolved' }]);
    expect(classified.legacyClassification).toBeUndefined();
    expect(classified.reviewReasons).not.toContain('classification_unresolved');
    expect(classified.reviewReasons).not.toContain('subtype_inferred');
    expect(computeFlowMetrics([classified], period)).toMatchObject({ income: 10000, inflow: 10000 });
  });

  it('uses an explicit saved Income category to recover a missing old subtype at the storage boundary', () => {
    const migrated = migrateTransactionCategories({ category: 'income', sourceType: 'bank', type: 'credit' }, { fromStorage: true });
    expect(migrated.transactionSubType).toBe('income');
    expect(migrated.unresolved).toBe(false);
    expect(migrated.legacyClassification).toEqual({ category: 'income', unresolved: false });
  });

  it('does not treat an unresolved card receipt as bank income or bank inflow', () => {
    const row = restore({ sourceType: SourceType.CreditCard, category: 'other' });
    expect(row.transactionSubType).toBeUndefined();
    expect(computeFlowMetrics([row], period)).toMatchObject({ income: 0, inflow: 0, spend: 0 });
  });

  it('never reclassifies a canonical valid row by words in its narration', () => {
    const original = { id: 'canonical', date: '2025-11-10T00:00:00.000Z', amount: 125,
      description: 'CC PAYMENT loan EMI salary', category: 'groceries', transactionSubType: 'purchase',
      sourceType: SourceType.Bank, type: TransactionType.Debit, reviewReasons: [], localCurrency: INR, isInternational: false,
      categorizedBy: CategorizedBy.Manual, categoryConfidence: 0.9, sourceFileHash: 'hash', sourceLine: 5 };
    const restored = Transaction.fromJSON(original);
    expect(restored.toJSON()).toMatchObject(original);
    expect(restored.legacyClassification).toBeUndefined();
  });

  it('preserves all unrelated source, currency, anomaly and confidence evidence', () => {
    const metadata = { sourceFileHash: 'original-hash', sourceLine: 8, originalText: 'original row',
      merchant: 'Synthetic merchant', balance: 12000, categoryConfidence: 0.8, llmConfidence: 0.95,
      verificationConfidence: 0.9, isAnomaly: true, anomalyDismissed: true,
      originalCurrency: { code: 'USD', symbol: '$', name: 'US Dollar' }, originalAmount: 12 };
    const row = restore({ ...metadata, category: 'other' });
    expect(row.toJSON()).toMatchObject(metadata);
    expect(row.localCurrency).toEqual(INR);
    expect(row.amount).toBe(10000);
  });

  it('does not clear or rewrite the existing saved hard flags investigated separately as V-20', () => {
    const first = restore({ transactionSubType: 'purchase', type: TransactionType.Debit, category: 'other',
      reviewReasons: ['subtype_inferred', 'classification_unresolved'], categorizedBy: CategorizedBy.Keyword,
      llmConfidence: 0.95 });
    const before = first.toJSON();
    expect(first.legacyClassification).toBeUndefined();
    expect(Transaction.fromJSON(before).toJSON()).toEqual(before);
    expect(first.reviewReasons).toEqual(['subtype_inferred', 'classification_unresolved']);
  });

  it('manual classification resolves the receipt while preserving its original classification evidence', () => {
    const row = restore({ category: 'other', amount: 700 });
    const edited = buildSavedTransactionEdit(row, { ...savedEditOf(row), transactionSubType: 'income', category: 'income' }).transaction;
    expect(edited.reviewReasons).not.toContain('classification_unresolved');
    expect(edited.legacyClassification).toEqual({ subtype: 'deposit', category: 'other', unresolved: false });
    expect(computeFlowMetrics([edited], period)).toMatchObject({ income: 700, inflow: 700, spend: 0 });
    expect(Transaction.fromJSON(edited.toJSON()).toJSON()).toEqual(edited.toJSON());
  });

  it('repairs a category object without discarding its saved identity', () => {
    const row = restore({ category: { id: 'interest' }, transactionSubType: 'interest' });
    expect(row.category.id).toBe('interest');
  });

  it.each(['cc_bill_payment', 'loans'])('renames old debt subtype without replacing a saved %s category', category => {
    const row = restore({ type: TransactionType.Debit, category, transactionSubType: 'debt_payment' });
    expect(row.transactionSubType).toBe('debt');
    expect(row.category.id).toBe(category);
  });

  it('does not infer a debt category from an ambiguous bank debit or its description', () => {
    const saved = { sourceType: 'bank', type: 'debit', category: '',
      transactionSubType: 'debt', description: 'CC Payment Loan EMI' };
    const result = migrateTransactionCategories(saved);
    expect(result.categoryId).toBe('other');
    expect(result.transactionSubType).toBe('debt');
    expect(result.unresolved).toBe(true);
  });

  it('does not infer own-account ownership or spending for a generic old transfer debit', () => {
    const row = restore({ type: TransactionType.Debit, transactionSubType: 'transfer_out', category: 'transfer' });
    expect(row.transactionSubType).toBeUndefined();
    expect(row.reviewReasons).toContain('classification_unresolved');
    expect(computeFlowMetrics([row], period)).toMatchObject({ outflow: 10000, inflow: 0, spend: 0, income: 0, debtPayments: 0, investment: 0 });
  });

  it('does not repair an invalid current category combination by guessing from description', () => {
    const saved = { sourceType: 'bank', type: 'debit', category: 'groceries',
      transactionSubType: 'debt', description: 'CC Payment' };
    const result = migrateTransactionCategories(saved);
    expect(result.categoryId).toBe('groceries');
    expect(result.transactionSubType).toBe('debt');
  });

  it.each(['', 'removed-category'])('restores Interest when category "%s" gives no alternative', category => {
    const result = migrateTransactionCategories({ category, sourceType: 'bank', type: 'credit', transactionSubType: 'interest' }, { fromStorage: true });
    expect(result).toMatchObject({ categoryId: 'interest', transactionSubType: 'interest', unresolved: false });
  });

  it.each([
    ['credit_card', 'debit', 'emi', 'other'],
    ['credit_card', 'credit', 'refund', 'income'],
    ['credit_card', 'credit', 'income', 'income'],
    ['bank', 'credit', 'interest', 'salary'],
    ['bank', 'credit', 'purchase', 'groceries'],
    ['bank', 'debit', 'purchase', 'investment'],
    ['bank', 'debit', 'debt', 'groceries'],
    ['bank', 'debit', 'bill_payment', 'bills'],
  ])('withholds unsupported saved %s %s %s / %s and retains the original values', (sourceType, type, transactionSubType, category) => {
    const result = migrateTransactionCategories({ sourceType, type, transactionSubType, category }, { fromStorage: true });
    expect(result.unresolved).toBe(true);
    expect(result.transactionSubType).toBeUndefined();
    expect(result.categoryId).toBe(category === 'salary' ? 'income' : category);
    expect(result.legacyClassification).toEqual({ subtype: transactionSubType, category, unresolved: true });
  });

  it.each(['payment', 'bill_payment', 'debt_payment'])('keeps a compatible %s as debt', transactionSubType => {
    expect(migrateTransactionCategories({ sourceType: 'bank', type: 'debit', transactionSubType,
      category: 'cc_bill_payment' }, { fromStorage: true })).toMatchObject({
      transactionSubType: 'debt', categoryId: 'cc_bill_payment', unresolved: false,
    });
  });
});
