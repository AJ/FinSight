import { expect, it } from 'vitest';
import { Transaction } from '@/models/Transaction';
import { SourceType, TransactionType } from '@/types';
import { applyFilters, hasFilters } from '@/app/transactions/pageFilters';
import { needsSavedClassification, classificationExplanation } from '@/lib/review/savedClassification';

function unresolved(sourceType: SourceType, type: TransactionType, subtype: string, category: string) {
  return Transaction.fromJSON({
    id: subtype, description: 'Statement entry', date: '2025-11-10', amount: 500,
    sourceType, type, category, isInternational: false, reviewReasons: [],
    localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
    legacyClassification: { subtype, category, unresolved: true },
  });
}

it('explains the actual conflict and cash movement for a bank debit', () => {
  const row = unresolved(SourceType.Bank, TransactionType.Debit, 'purchase', 'investment');
  expect(classificationExplanation(row)).toContain('Purchase subtype conflicts with the Investment category');
  expect(classificationExplanation(row)).toContain('money paid out');
  expect(classificationExplanation(row)).toContain('excluded from spending and investments');
});

it('does not describe every credit as a purchase or a refund', () => {
  const bank = unresolved(SourceType.Bank, TransactionType.Credit, 'deposit', 'other');
  const card = unresolved(SourceType.CreditCard, TransactionType.Credit, 'unknown', 'other');
  expect(classificationExplanation(bank)).toContain('money received');
  expect(classificationExplanation(bank)).not.toContain('saved as a purchase');
  expect(classificationExplanation(card)).toContain('card credit');
  expect(classificationExplanation(card)).not.toContain('money received');
});

it('isolates excluded saved rows, even when a classified row has another active review reason', () => {
  const row = unresolved(SourceType.Bank, TransactionType.Credit, 'purchase', 'groceries');
  const corrected = row.cloneWith({ id: 'fixed', transactionSubType: 'refund', reviewReasons: ['date_unchecked'],
    legacyClassification: { ...row.legacyClassification, unresolved: false } });
  const working = corrected.cloneWith({ id: 'other', legacyClassification: undefined, reviewReasons: ['classification_unresolved'] });
  expect([row, corrected, working].map(needsSavedClassification)).toEqual([true, false, false]);
  const filters = { search: '', type: 'all', source: 'all', category: 'all', needsReviewOnly: false,
    anomalyOnly: false, classificationOnly: true } as const;
  expect(hasFilters(filters)).toBe(true);
  expect(applyFilters([row, corrected, working], filters)).toEqual([row]);
  expect(applyFilters([row], { ...filters, source: 'credit_card' })).toEqual([]);
});
