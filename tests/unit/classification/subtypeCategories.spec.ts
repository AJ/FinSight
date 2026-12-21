import { describe, it, expect } from 'vitest';
import { defaultSubtype, categoriesFor, isValidCombo } from '@/lib/classification/subtypeCategories';
import { TransactionType } from '@/models/TransactionType';
import { SourceType } from '@/models/SourceType';
import { TRANSACTION_SUB_TYPES } from '@/models/Transaction';
import { DEFAULT_CATEGORIES } from '@/lib/categorization/categories';
// categoriesFor resolves ids through the Category registry, which is populated
// by the module-load side effects of categories.ts. Import it so the registry
// is populated (same precondition the app guarantees; categorizer.spec does
// the same).
import '@/lib/categorization/categories';

describe('source-aware classification permissions', () => {
  // Independent expectations from the approved table, not derived from the helper.
  const purchases = ['groceries', 'dining', 'transportation', 'utilities', 'housing',
    'healthcare', 'entertainment', 'shopping', 'bills', 'insurance', 'education', 'travel', 'other'];
  const debit = {
    purchase: purchases, bank_charge: ['fees'], charge: ['fees', 'taxes'],
    refund: [], income: [], interest: ['interest'], rewards: [], withdrawal: ['cash_withdrawal'],
    debt: ['loans'], investment: ['investment', 'loans'], self_transfer: ['transfer'], adjustment: ['adjustment'],
  };
  const credit = {
    purchase: [], bank_charge: [], charge: [], refund: [...purchases, 'fees', 'taxes'],
    income: [], interest: ['interest'], rewards: ['cashback'], withdrawal: [],
    debt: ['loans'], investment: ['investment', 'loans', 'dividends'], self_transfer: ['transfer'], adjustment: ['adjustment'],
  };

  it.each([SourceType.Bank, SourceType.CreditCard])('checks every direction, subtype and category for %s', source => {
    for (const direction of [TransactionType.Debit, TransactionType.Credit]) {
      for (const subtype of TRANSACTION_SUB_TYPES) {
        let expected = [...(direction === TransactionType.Debit ? debit : credit)[subtype]];
        if (subtype === 'income' && source === SourceType.Bank && direction === TransactionType.Credit) expected = ['income'];
        if (subtype === 'debt' && ((source === SourceType.Bank && direction === TransactionType.Debit) ||
          (source === SourceType.CreditCard && direction === TransactionType.Credit))) expected = ['cc_bill_payment', 'loans'];
        expect(categoriesFor(subtype, direction, source).map(c => c.id), `${source}/${direction}/${subtype}`).toEqual(expected);
        for (const category of DEFAULT_CATEGORIES) {
          expect(isValidCombo(subtype, category.id, direction, source), `${source}/${direction}/${subtype}/${category.id}`)
            .toBe(expected.includes(category.id));
        }
      }
    }
  });

  it.each([undefined, null, 'unknown'])('does not treat missing/invalid source %s as Bank', source => {
    expect(categoriesFor('purchase', TransactionType.Debit, source as SourceType)).toEqual([]);
    expect(isValidCombo('purchase', 'shopping', TransactionType.Debit, source as SourceType)).toBe(false);
  });

  it.each([SourceType.Bank, SourceType.CreditCard])('allows explicit adjustments in either direction for %s without a bill-payment exception', source => {
    for (const direction of [TransactionType.Debit, TransactionType.Credit]) {
      expect(isValidCombo('adjustment', 'adjustment', direction, source)).toBe(true);
    }
    const reversalDirection = source === SourceType.Bank ? TransactionType.Credit : TransactionType.Debit;
    expect(isValidCombo('debt', 'cc_bill_payment', reversalDirection, source)).toBe(false);
  });
});

describe('defaultSubtype', () => {
  it('uses purchase as the debit routing placeholder', () => {
    expect(defaultSubtype(TransactionType.Debit)).toEqual({
      transactionSubType: 'purchase',
    });
  });

  it('uses income as the credit routing placeholder', () => {
    expect(defaultSubtype(TransactionType.Credit)).toEqual({
      transactionSubType: 'income',
    });
  });
});


describe('direction-aware investment combinations', () => {
  it.each([TransactionType.Debit, TransactionType.Credit])('allows investment and lending under %s', direction => {
    expect(isValidCombo('investment', 'investment', direction, SourceType.Bank)).toBe(true);
    expect(isValidCombo('investment', 'loans', direction, SourceType.Bank)).toBe(true);
    expect(isValidCombo('debt', 'loans', direction, SourceType.Bank)).toBe(true);
  });

  it('allows dividends only on Investment credits', () => {
    expect(categoriesFor('investment', TransactionType.Credit, SourceType.Bank).map(c => c.id))
      .toEqual(['investment', 'loans', 'dividends']);
    expect(categoriesFor('investment', TransactionType.Debit, SourceType.Bank).map(c => c.id))
      .toEqual(['investment', 'loans']);
    expect(isValidCombo('investment', 'dividends', TransactionType.Credit, SourceType.Bank)).toBe(true);
    expect(isValidCombo('investment', 'dividends', TransactionType.Debit, SourceType.Bank)).toBe(false);
    expect(isValidCombo('income', 'dividends', TransactionType.Credit, SourceType.Bank)).toBe(false);
  });

  it('does not offer categories for a direction-invalid subtype', () => {
    expect(categoriesFor('income', TransactionType.Debit, SourceType.Bank)).toEqual([]);
    expect(categoriesFor('purchase', TransactionType.Credit, SourceType.Bank)).toEqual([]);
  });
});
// categoriesFor is the M:N subtype→category map. It drives the review-dropdown
// cascade and the invalid_subtype_category reason, so its sets must be exactly
// the categories reachable under each subtype.
describe('categoriesFor', () => {
  it('returns the spending categories for purchase', () => {
    const ids = categoriesFor('purchase', TransactionType.Debit, SourceType.Bank).map((c) => c.id);
    expect(ids).toHaveLength(13);
    expect(ids).toEqual(expect.arrayContaining([
      'groceries', 'dining', 'transportation', 'utilities', 'housing',
      'healthcare', 'entertainment', 'shopping', 'bills', 'insurance',
      'education', 'travel', 'other',
    ]));
    // A purchase can never be income or a fee.
    expect(ids).not.toContain('income');
    expect(ids).not.toContain('fees');
  });

  it('returns the single-category set for each scalar subtype', () => {
    expect(categoriesFor('bank_charge', TransactionType.Debit, SourceType.Bank).map((c) => c.id)).toEqual(['fees']);
    expect(categoriesFor('income', TransactionType.Credit, SourceType.Bank).map((c) => c.id)).toEqual(['income']);
    expect(categoriesFor('interest', TransactionType.Debit, SourceType.Bank).map((c) => c.id)).toEqual(['interest']);
    expect(categoriesFor('rewards', TransactionType.Credit, SourceType.Bank).map((c) => c.id)).toEqual(['cashback']);
    expect(categoriesFor('withdrawal', TransactionType.Debit, SourceType.Bank).map((c) => c.id)).toEqual(['cash_withdrawal']);
    expect(categoriesFor('investment', TransactionType.Debit, SourceType.Bank).map((c) => c.id)).toEqual(['investment', 'loans']);
    expect(categoriesFor('self_transfer', TransactionType.Debit, SourceType.Bank).map((c) => c.id)).toEqual(['transfer']);
    expect(categoriesFor('adjustment', TransactionType.Debit, SourceType.Bank).map((c) => c.id)).toEqual(['adjustment']);
  });

  it('returns the two-category sets for charge and debt', () => {
    expect(categoriesFor('charge', TransactionType.Debit, SourceType.Bank).map((c) => c.id)).toEqual(['fees', 'taxes']);
    expect(categoriesFor('debt', TransactionType.Debit, SourceType.Bank).map((c) => c.id)).toEqual(['cc_bill_payment', 'loans']);
  });

  it('never returns undefined entries — every mapped id resolves to a registered Category', () => {
    // categoriesFor filters out ids that Category.fromId can't resolve. If a
    // category id in the map ever drifts from the registry, the set silently
    // shrinks, so assert every entry is a real Category instance.
    const subtypes = [
      'purchase', 'bank_charge', 'charge', 'income', 'interest', 'rewards',
      'withdrawal', 'debt', 'investment', 'self_transfer', 'adjustment',
      'refund',
    ] as const;
    for (const sub of subtypes) {
      for (const c of categoriesFor(sub, ['income', 'rewards', 'refund'].includes(sub) ? TransactionType.Credit : TransactionType.Debit, SourceType.Bank)) {
        expect(c).toBeTruthy();
        expect(typeof c.id).toBe('string');
      }
    }
  });

  it('refund unions purchase + bank_charge + charge with no duplicate categories', () => {
    // A refund keeps the category of whatever was refunded, so its reachable
    // set is the union of the spending-eligible categories. 'fees' is listed
    // under both bank_charge and charge, so a naive concat lists it twice — the
    // union must dedup.
    const ids = categoriesFor('refund', TransactionType.Credit, SourceType.Bank).map((c) => c.id);

    // A member from each contributing subtype is reachable.
    expect(ids).toEqual(expect.arrayContaining(['groceries', 'fees', 'taxes']));
    // income is not part of the refund union.
    expect(ids).not.toContain('income');

    // No category appears twice — the 'fees' duplication regression guard.
    expect(new Set(ids).size).toBe(ids.length);
  });
});

// isValidCombo is the predicate form of categoriesFor, used to flag a category
// that isn't reachable under its subtype (invalid_subtype_category).
describe('isValidCombo', () => {
  it('is true for reachable (subtype, category) pairs', () => {
    expect(isValidCombo('purchase', 'groceries', TransactionType.Debit, SourceType.Bank)).toBe(true);
    expect(isValidCombo('income', 'income', TransactionType.Credit, SourceType.Bank)).toBe(true);
    expect(isValidCombo('bank_charge', 'fees', TransactionType.Debit, SourceType.Bank)).toBe(true);
    expect(isValidCombo('charge', 'taxes', TransactionType.Debit, SourceType.Bank)).toBe(true);
    expect(isValidCombo('debt', 'cc_bill_payment', TransactionType.Debit, SourceType.Bank)).toBe(true);
  });

  it('is false when the category is not reachable under the subtype', () => {
    expect(isValidCombo('income', 'groceries', TransactionType.Credit, SourceType.Bank)).toBe(false);
    expect(isValidCombo('purchase', 'income', TransactionType.Debit, SourceType.Bank)).toBe(false);
    expect(isValidCombo('withdrawal', 'groceries', TransactionType.Debit, SourceType.Bank)).toBe(false);
  });

  it('is false for an unknown category id', () => {
    expect(isValidCombo('purchase', 'nonexistent', TransactionType.Debit, SourceType.Bank)).toBe(false);
  });

  it('treats refund as reachable for purchase/bank_charge/charge categories only', () => {
    expect(isValidCombo('refund', 'groceries', TransactionType.Credit, SourceType.Bank)).toBe(true);
    expect(isValidCombo('refund', 'fees', TransactionType.Credit, SourceType.Bank)).toBe(true);
    expect(isValidCombo('refund', 'taxes', TransactionType.Credit, SourceType.Bank)).toBe(true);
    // income and cash_withdrawal are not in the refund union.
    expect(isValidCombo('refund', 'income', TransactionType.Credit, SourceType.Bank)).toBe(false);
    expect(isValidCombo('refund', 'cash_withdrawal', TransactionType.Credit, SourceType.Bank)).toBe(false);
  });
});
