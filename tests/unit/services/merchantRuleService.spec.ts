import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
  findMerchantRuleForTransaction,
  teachMerchantRuleFromTransaction,
  teachMerchantRulesFromConfirmedTransactions,
} from '@/lib/services/merchantRuleService';
import { makeTransaction, makeCategory } from '@tests/unit/factories';
import { useMerchantRuleStore } from '@/lib/store/merchantRuleStore';
import { CategorizedBy, TransactionType } from '@/types';

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useMerchantRuleStore.setState({ rules: [] });
});

describe('findMerchantRuleForTransaction', () => {
  it('returns undefined when no rules exist', () => {
    const tx = makeTransaction({ description: 'AMAZON PURCHASE' });

    expect(findMerchantRuleForTransaction(tx)).toBeUndefined();
  });

  it('finds a rule after one is learned for the same merchant', () => {
    const teachingTx = makeTransaction({ description: 'AMAZON PURCHASE', merchant: 'Amazon' });
    teachMerchantRuleFromTransaction(teachingTx);

    // Different descriptions with the same identified merchant.
    const lookupTx = makeTransaction({ description: 'AMAZON RETAIL', merchant: 'Amazon' });
    const rule = findMerchantRuleForTransaction(lookupTx);

    expect(rule).toBeDefined();
    expect(rule!.activeCategoryId).toBe('shopping');
  });
});

describe('teachMerchantRuleFromTransaction', () => {
  it('stores a rule and returns true', () => {
    const tx = makeTransaction({
      description: 'NETFLIX SUBSCRIPTION',
      category: makeCategory('entertainment'),
    });

    const result = teachMerchantRuleFromTransaction(tx);

    expect(result).toBe(true);
    const rule = findMerchantRuleForTransaction(tx);
    expect(rule).toBeDefined();
    expect(rule!.activeCategoryId).toBe('entertainment');
  });
});

describe('teachMerchantRulesFromConfirmedTransactions', () => {
  it('learns from category changes with manual categorization', () => {
    const original = makeTransaction({ id: 'tx-1', category: makeCategory('other') });
    const reviewed = makeTransaction({
      id: 'tx-1',
      category: makeCategory('shopping'),
      categorizedBy: CategorizedBy.Manual,
    });

    const count = teachMerchantRulesFromConfirmedTransactions({ [original.id]: original.category.id }, [reviewed]);

    expect(count).toBe(1);
    const rule = findMerchantRuleForTransaction(reviewed);
    expect(rule).toBeDefined();
    expect(rule!.activeCategoryId).toBe('shopping');
  });

  it('skips transactions with no category change', () => {
    const tx = makeTransaction({ id: 'tx-1', categorizedBy: CategorizedBy.Manual });

    const count = teachMerchantRulesFromConfirmedTransactions({ [tx.id]: tx.category.id }, [tx]);

    expect(count).toBe(0);
  });

  it('skips transactions not in original list', () => {
    const reviewed = makeTransaction({
      id: 'tx-unknown',
      category: makeCategory('shopping'),
      categorizedBy: CategorizedBy.Manual,
    });

    const count = teachMerchantRulesFromConfirmedTransactions({}, [reviewed]);

    expect(count).toBe(0);
  });

  it('skips category changes from non-manual categorization', () => {
    const original = makeTransaction({ id: 'tx-1', category: makeCategory('other') });
    const reviewed = makeTransaction({
      id: 'tx-1',
      category: makeCategory('shopping'),
      categorizedBy: CategorizedBy.AI,
    });

    const count = teachMerchantRulesFromConfirmedTransactions({ [original.id]: original.category.id }, [reviewed]);

    expect(count).toBe(0);
  });

  it('learns from multiple changed transactions', () => {
    const originals = [
      makeTransaction({ id: 'tx-1', description: 'AMAZON', category: makeCategory('other') }),
      makeTransaction({ id: 'tx-2', description: 'NETFLIX', category: makeCategory('other') }),
    ];

    const reviewed = [
      makeTransaction({
        id: 'tx-1',
        description: 'AMAZON',
        category: makeCategory('shopping'),
        categorizedBy: CategorizedBy.Manual,
      }),
      makeTransaction({
        id: 'tx-2',
        description: 'NETFLIX',
        category: makeCategory('entertainment'),
        categorizedBy: CategorizedBy.Manual,
      }),
    ];

    const count = teachMerchantRulesFromConfirmedTransactions(
      Object.fromEntries(originals.map(transaction => [transaction.id, transaction.category.id])), reviewed,
    );

    expect(count).toBe(2);
    expect(findMerchantRuleForTransaction(reviewed[0])?.activeCategoryId).toBe('shopping');
    expect(findMerchantRuleForTransaction(reviewed[1])?.activeCategoryId).toBe('entertainment');
  });

  // ── Gap coverage ──────────────────────────────────────────────────────────────

  it('teachMerchantRuleFromTransaction returns false when decision is null', () => {
    // Deliberately malformed legacy state, not a valid extraction fixture.
    const tx = makeTransaction({ category: makeCategory('shopping') }).cloneWith({ description: '' });

    const result = teachMerchantRuleFromTransaction(tx);

    expect(result).toBe(false);
  });

  it('counter does not increment when teachMerchantRuleFromTransaction returns false', () => {
    // One transaction that produces a null decision (no name or description),
    // paired with a valid one that produces a real decision.
    const originals = [
      makeTransaction({ id: 'tx-digits', category: makeCategory('other') }).cloneWith({ description: '' }),
      makeTransaction({ id: 'tx-valid', description: 'NETFLIX', category: makeCategory('other') }),
    ];

    const reviewed = [
      makeTransaction({
        id: 'tx-digits',
        category: makeCategory('shopping'),
        categorizedBy: CategorizedBy.Manual,
      }).cloneWith({ description: '' }),
      makeTransaction({
        id: 'tx-valid',
        description: 'NETFLIX',
        category: makeCategory('entertainment'),
        categorizedBy: CategorizedBy.Manual,
      }),
    ];

    const count = teachMerchantRulesFromConfirmedTransactions(
      Object.fromEntries(originals.map(transaction => [transaction.id, transaction.category.id])), reviewed,
    );

    // Only the NETFLIX transaction should increment the counter
    expect(count).toBe(1);
    expect(findMerchantRuleForTransaction(reviewed[1])?.activeCategoryId).toBe('entertainment');
  });

  it('returns 0 for an empty baseline and reviewed array', () => {
    const count = teachMerchantRulesFromConfirmedTransactions({}, []);

    expect(count).toBe(0);
  });

  it('handles multiple competing rules for different merchants', () => {
    // Teach two different merchant rules
    const amazonOriginal = makeTransaction({ id: 'tx-1', description: 'AMAZON', category: makeCategory('other') });
    const netflixOriginal = makeTransaction({ id: 'tx-2', description: 'NETFLIX', category: makeCategory('other') });

    const amazonReviewed = makeTransaction({
      id: 'tx-1',
      description: 'AMAZON',
      merchant: 'Amazon',
      category: makeCategory('shopping'),
      categorizedBy: CategorizedBy.Manual,
    });
    const netflixReviewed = makeTransaction({
      id: 'tx-2',
      description: 'NETFLIX',
      merchant: 'Netflix',
      category: makeCategory('entertainment'),
      categorizedBy: CategorizedBy.Manual,
    });

    const count = teachMerchantRulesFromConfirmedTransactions(
      { [amazonOriginal.id]: amazonOriginal.category.id, [netflixOriginal.id]: netflixOriginal.category.id },
      [amazonReviewed, netflixReviewed],
    );

    expect(count).toBe(2);

    // Verify each rule matches only its own merchant
    const amazonLookup = makeTransaction({ description: 'AMAZON RETAIL', merchant: 'Amazon' });
    const netflixLookup = makeTransaction({ description: 'NETFLIX SUBSCRIPTION', merchant: 'Netflix' });

    expect(findMerchantRuleForTransaction(amazonLookup)?.activeCategoryId).toBe('shopping');
    expect(findMerchantRuleForTransaction(netflixLookup)?.activeCategoryId).toBe('entertainment');
  });

  it.each(['toString', 'constructor', '__proto__'])('does not treat inherited %s as an original transaction', (id) => {
    const reviewed = makeTransaction({ id, category: makeCategory('dining'), categorizedBy: CategorizedBy.Manual });
    expect(teachMerchantRulesFromConfirmedTransactions({}, [reviewed])).toBe(0);
    expect(useMerchantRuleStore.getState().rules).toEqual([]);
  });

  it('uses the corrected direction when a manual category correction teaches a rule', () => {
    const reviewed = makeTransaction({ id: 'corrected', description: 'Coffee Shop', type: 'credit',
      transactionSubType: 'refund', category: makeCategory('dining'), categorizedBy: CategorizedBy.Manual });
    expect(teachMerchantRulesFromConfirmedTransactions({ corrected: 'shopping' }, [reviewed])).toBe(1);
    expect(findMerchantRuleForTransaction(reviewed)).toMatchObject({ direction: 'credit', activeCategoryId: 'dining' });
    expect(findMerchantRuleForTransaction(reviewed.cloneWith({ type: TransactionType.Debit, transactionSubType: 'purchase' }))).toBeUndefined();
  });
});
