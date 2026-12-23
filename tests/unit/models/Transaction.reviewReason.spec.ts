import { describe, it, expect } from 'vitest';
import { Transaction } from '@/models/Transaction';
import { TransactionType } from '@/models/TransactionType';
import '@/lib/categorization/categories';

function makeTxn(): Transaction {
  return Transaction.fromJSON({
    id: 'id', date: '2026-01-01', description: 'd', amount: 100, type: TransactionType.Debit,
    category: 'other', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
    transactionSubType: 'purchase', reviewReasons: [], isInternational: false,
  });
}

describe('explicit inferred restoration', () => {
  it('preserves confirmed manual rows with zero extraction confidence through reload', () => {
    const t = makeTxn().cloneWith({ categorizedBy: 'manual' as import('@/models/CategorizedBy').CategorizedBy, llmConfidence: 0 });
    expect(Transaction.fromJSON(t.toJSON()).reviewReasons).toEqual([]);
    expect(Transaction.fromJSON(t.toJSON()).llmConfidence).toBe(0);
  });

  it('repairs only legacy inferred rows without an explicit reason list', () => {
    const json = { ...makeTxn().toJSON(), llmConfidence: 0 };
    delete json.reviewReasons;
    expect(Transaction.fromJSON(json).reviewReasons).toEqual(['subtype_inferred']);
    expect(Transaction.fromJSON({ ...json, reviewReasons: [] }).reviewReasons).toEqual([]);
  });

  it('retains unresolved status through repeated serialization', () => {
    let txn = makeTxn().cloneWith({ reviewReasons: ['classification_unresolved', 'fingerprint_collision'] });
    for (let i = 0; i < 3; i++) txn = Transaction.fromJSON(txn.toJSON());
    expect(txn.reviewReasons).toEqual(['classification_unresolved', 'fingerprint_collision']);
  });
});

describe('reviewReasons round-trip (list model, spec §6.4)', () => {
  it('defaults to [] (clean)', () => {
    expect(makeTxn().reviewReasons).toEqual([]);
  });

  it('cloneWith reviewReasons persists through toJSON/fromJSON', () => {
    const t = makeTxn().cloneWith({ reviewReasons: ['self_transfer_unresolved', 'low_confidence'] });
    expect(Transaction.fromJSON(t.toJSON()).reviewReasons).toEqual(['self_transfer_unresolved', 'low_confidence']);
  });

  it('cloneWith reviewReasons: [] clears the list', () => {
    const t = makeTxn().cloneWith({ reviewReasons: ['low_confidence'] });
    const cleared = t.cloneWith({ reviewReasons: [] });
    expect(cleared.reviewReasons).toEqual([]);
  });
});
