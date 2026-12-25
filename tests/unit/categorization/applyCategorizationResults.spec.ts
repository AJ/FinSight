import { describe, it, expect } from 'vitest';
import { applyCategorizationResults } from '@/lib/categorization/aiCategorizer';
import { makeTransaction, makeCategory } from '@tests/unit/factories';
import { TransactionType } from '@/models/TransactionType';
import { SourceType } from '@/models/SourceType';
import { Transaction, type TransactionSubType } from '@/models/Transaction';
import '@/lib/categorization/categories';

function makeTxn(subType: TransactionSubType, type: TransactionType) {
  return makeTransaction({
    id: 't1',
    type: type === TransactionType.Credit ? 'credit' : 'debit',
    transactionSubType: subType,
  });
}

// The categorizer produces ONLY invalid_subtype_category and self_transfer_unresolved
// (spec §6.3 reasons 4–5). low_confidence is NOT its job — that moved to the
// verification stamper, which reads both verification and category confidence.
describe('explicit classification certainty', () => {
  it('restores legacy source-invalid classification without silently repairing it', () => {
    const old = makeTransaction({ sourceType: SourceType.CreditCard, type: 'credit', transactionSubType: 'income',
      category: makeCategory('income') });
    const saved = old.toJSON();
    expect(Transaction.fromJSON(saved).toJSON()).toEqual(saved);
    expect(old.reviewReasons).toEqual([]);
  });
  it.each([
    [SourceType.Bank, TransactionType.Debit, 'debt', 'cc_bill_payment', true],
    [SourceType.Bank, TransactionType.Credit, 'debt', 'cc_bill_payment', false],
    [SourceType.CreditCard, TransactionType.Credit, 'debt', 'cc_bill_payment', true],
    [SourceType.CreditCard, TransactionType.Debit, 'debt', 'cc_bill_payment', false],
    [SourceType.Bank, TransactionType.Credit, 'income', 'income', true],
    [SourceType.CreditCard, TransactionType.Credit, 'income', 'income', false],
  ] as const)('checks confirmed %s/%s/%s/%s without rewriting transaction data', (sourceType, type, subtype, category, valid) => {
    const txn = makeTxn('purchase', type).cloneWith({ sourceType, llmConfidence: 0.82 });
    const result = applyCategorizationResults([txn], [{ id: txn.id, transactionSubType: subtype, category, confidence: 0.99, source: 'ai' }])[0];
    expect(result.reviewReasons).toEqual(valid ? [] : ['invalid_subtype_category']);
    expect(result.transactionSubType).toBe(subtype);
    expect(result.category.id).toBe(category);
    expect(result.toJSON()).toMatchObject({ id: txn.id, description: txn.description, amount: txn.amount,
      type: txn.type, sourceType: txn.sourceType, llmConfidence: 0.82 });
  });

  it('keeps a card Income fallback inferred even when no permitted category exists', () => {
    const txn = makeTxn('income', TransactionType.Credit).cloneWith({ sourceType: SourceType.CreditCard });
    const result = applyCategorizationResults([txn], [{ id: txn.id, category: 'other', confidence: 0.3, source: 'keyword' }])[0];
    expect(result.reviewReasons).toContain('subtype_inferred');
    expect(result.categorizedBy).toBe('keyword');
  });
  it('preserves placeholders and extraction confidence when unresolved, and rejects silent reclassification', () => {
    const txn = makeTxn('income', TransactionType.Credit).cloneWith({ llmConfidence: 0.82 });
    const out = applyCategorizationResults([txn], [{ id: 't1', classificationStatus: 'unresolved', source: 'ai' }])[0];
    expect(out.category).toEqual(txn.category);
    expect(out.transactionSubType).toBe(txn.transactionSubType);
    expect(out.llmConfidence).toBe(0.82);
    expect(out.reviewReasons).toContain('classification_unresolved');
    expect(applyCategorizationResults([out], [{ id: 't1', category: 'income', transactionSubType: 'income', confidence: 1, source: 'ai' }])[0]).toBe(out);
  });

  it('a confirmed result clears stale classification reasons without changing extraction confidence', () => {
    const txn = makeTxn('purchase', TransactionType.Debit).cloneWith({
      llmConfidence: 0,
      reviewReasons: ['subtype_inferred', 'invalid_subtype_category', 'subtype_direction_mismatch', 'self_transfer_unresolved', 'fingerprint_collision', 'low_confidence'],
    });
    const out = applyCategorizationResults([txn], [{ id: 't1', transactionSubType: 'purchase', category: 'groceries', confidence: 0.95, source: 'ai' }])[0];
    expect(out.llmConfidence).toBe(0);
    expect(out.reviewReasons).toEqual(['fingerprint_collision', 'low_confidence']);
  });

  it('a fallback adds an explicit inferred reason without overwriting extraction confidence', () => {
    const txn = makeTxn('purchase', TransactionType.Debit).cloneWith({ llmConfidence: 0.82 });
    const out = applyCategorizationResults([txn], [{ id: 't1', category: 'groceries', confidence: 0.3, source: 'keyword' }])[0];
    expect(out.reviewReasons).toContain('subtype_inferred');
    expect(out.llmConfidence).toBe(0.82);
  });
});

describe('applyCategorizationResults — reviewReasons (collect-all, spec §6.3/§6.4)', () => {
  it.each([TransactionType.Credit, TransactionType.Debit])('validates dividend direction on %s classifier results', type => {
    const out = applyCategorizationResults(
      [makeTxn('investment', type)],
      [{ id: 't1', transactionSubType: 'investment', category: 'dividends', confidence: 0.95, source: 'ai' }],
    );
    expect(out[0].category.id).toBe('dividends');
    expect(out[0].transactionSubType).toBe('investment');
    expect(out[0].reviewReasons.includes('invalid_subtype_category')).toBe(type === TransactionType.Debit);
  });

  it.each([TransactionType.Credit, TransactionType.Debit])('accepts Investment/Loans classifier results on %s', type => {
    const out = applyCategorizationResults(
      [makeTxn('investment', type)],
      [{ id: 't1', transactionSubType: 'investment', category: 'loans', confidence: 0.95, source: 'ai' }],
    );
    expect(out[0].reviewReasons).toEqual([]);
  });

  it('flags invalid_subtype_category when category not valid under subtype', () => {
    // D1: classification is the subtype authority, so the result carries the subtype it is
    // asserting. 'purchase' + 'income' is an unreachable (subtype, category) combo.
    const out = applyCategorizationResults(
      [makeTxn('purchase', TransactionType.Debit)],
      [{ id: 't1', transactionSubType: 'purchase', category: 'income', confidence: 0.95, source: 'ai' as const }],
    );
    expect(out[0].reviewReasons).toContain('invalid_subtype_category');
  });

  it('flags self_transfer_unresolved when the resolved subtype is self_transfer (deterministic)', () => {
    // Thread #3: the stamp keys on the classifier's subtype decision, not a probabilistic
    // isSuspense flag. Every self_transfer is ownership-unresolved by definition.
    const out = applyCategorizationResults(
      [makeTxn('purchase', TransactionType.Debit)],
      [{ id: 't1', category: 'transfer', confidence: 0.5, source: 'ai' as const, transactionSubType: 'self_transfer' }],
    );
    expect(out[0].reviewReasons).toContain('self_transfer_unresolved');
    expect(out[0].transactionSubType).toBe('self_transfer');
  });

  it('does NOT stamp self_transfer_unresolved for a non-self_transfer subtype', () => {
    const out = applyCategorizationResults(
      [makeTxn('purchase', TransactionType.Debit)],
      [{ id: 't1', category: 'groceries', confidence: 0.9, source: 'ai' as const, transactionSubType: 'purchase' }],
    );
    expect(out[0].reviewReasons).not.toContain('self_transfer_unresolved');
  });

  it('collect-all: a self_transfer row with an invalid combo carries BOTH reasons', () => {
    // A row that is both an unresolved transfer and an invalid subtype/category combo.
    const out = applyCategorizationResults(
      [makeTxn('self_transfer', TransactionType.Debit)],
      [{ id: 't1', category: 'groceries', confidence: 0.5, source: 'ai' as const, transactionSubType: 'self_transfer' }],
    );
    expect(out[0].reviewReasons).toEqual(
      expect.arrayContaining(['self_transfer_unresolved', 'invalid_subtype_category']),
    );
  });

  it('does NOT stamp low_confidence — that is the verification stamper’s job (spec §6.3)', () => {
    // Even with category confidence 0.6 (< 0.85), the categorizer leaves low_confidence
    // to the verification stamper. A clean combo produces no categorizer-side reason.
    const out = applyCategorizationResults(
      [makeTxn('purchase', TransactionType.Debit)],
      [{ id: 't1', transactionSubType: 'purchase', category: 'groceries', confidence: 0.6, source: 'ai' as const }],
    );
    expect(out[0].reviewReasons).toEqual([]);
  });

  it('leaves reviewReasons empty when confident and consistent', () => {
    const out = applyCategorizationResults(
      [makeTxn('purchase', TransactionType.Debit)],
      [{ id: 't1', transactionSubType: 'purchase', category: 'groceries', confidence: 0.95, source: 'ai' as const }],
    );
    expect(out[0].reviewReasons).toEqual([]);
  });

  it('leaves a transaction unchanged when it has no result', () => {
    const txn = makeTxn('purchase', TransactionType.Debit);
    const out = applyCategorizationResults([txn], []);
    expect(out[0]).toBe(txn);
  });

  it('does NOT flag invalid_subtype_category when the subtype is inferred (llmConfidence 0)', () => {
    // CSV/XLS path: no real subtype, so it was inferred from direction (debit →
    // purchase, llmConfidence 0). A conflicting category (fees under purchase) is
    // the dummy's fault, not a data error — so the combo check is skipped.
    const txn = makeTransaction({ id: 't1', type: 'debit' }); // no subType → inferred
    expect(txn.reviewReasons).toContain('subtype_inferred'); // guardrail: this is the inferred signal

    const out = applyCategorizationResults(
      [txn],
      [{ id: 't1', category: 'fees', confidence: 0.95, source: 'ai' as const }],
    );
    expect(out[0].reviewReasons).toEqual(['subtype_inferred']);
  });

  it('flags the inferred subtype independently of category confidence', () => {
    const txn = makeTransaction({ id: 't1', type: 'debit' }); // inferred purchase
    const out = applyCategorizationResults(
      [txn],
      [{ id: 't1', category: 'fees', confidence: 0.5, source: 'ai' as const }],
    );
    expect(out[0].reviewReasons).toEqual(['subtype_inferred']);
  });
});
