import { describe, it, expect } from 'vitest';
import { buildStoredTransactionCategoryUpdate } from '@/lib/services/storedTransactionEditService';
import { makeTransaction, makeCategory } from '@tests/unit/factories';
import { CategorizedBy } from '@/models';

describe('buildStoredTransactionCategoryUpdate', () => {
  it('sets category from valid id', () => {
    const txn = makeTransaction({ category: makeCategory('old') });
    const result = buildStoredTransactionCategoryUpdate(txn, 'groceries', CategorizedBy.Manual);

    expect(result.category.id).toBe('groceries');
  });

  it('sets categorizedBy', () => {
    const txn = makeTransaction();
    const result = buildStoredTransactionCategoryUpdate(txn, 'groceries', CategorizedBy.AI);

    expect(result.categorizedBy).toBe(CategorizedBy.AI);
  });

  it('rejects an unknown category without silently retaining a different category', () => {
    const txn = makeTransaction();
    expect(() => buildStoredTransactionCategoryUpdate(txn, 'nonexistent_category_xyz', CategorizedBy.Manual))
      .toThrow('Select a known category');
    expect(txn.category.id).toBe('shopping');
  });
});
