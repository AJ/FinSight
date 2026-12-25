import { describe, it, expect } from 'vitest';
import {
  toCategorizationInput,
} from '@/lib/categorization/types';
import { TransactionType } from '@/models';
import { Transaction, Category, SourceType } from '@/types';
import '@/lib/categorization/categories';

function makeCategory(id: string): Category {
  return new Category(id, id, true);
}

function makeTransaction(overrides: Partial<Transaction> = {}): Transaction {
  return new Transaction(
    overrides.id || 'txn-1',
    overrides.date || new Date('2024-01-15'),
    overrides.description || 'Test Transaction',
    overrides.amount ?? 100,
    overrides.type ?? TransactionType.Debit,
    overrides.category ?? makeCategory('shopping'),
    undefined,  // balance
    undefined,  // merchant
    undefined,  // originalText
    undefined,  // categoryConfidence
    undefined,  // categorizedBy
    overrides.sourceType,  // sourceType
    undefined,  // statementId
    undefined,  // cardIssuer
    undefined,  // cardLastFour
    undefined,  // cardHolder
    { code: 'INR', symbol: '₹', name: 'Indian Rupee' },  // localCurrency
    undefined,  // originalCurrency
    undefined,  // originalAmount
    undefined,  // isInternational
    undefined,  // isAnomaly
    undefined,  // anomalyTypes
    undefined,  // anomalyDetails
    undefined,  // anomalyDismissed
    overrides.transactionSubType,  // transactionSubType
  );
}

describe('toCategorizationInput', () => {
  it('converts full Transaction to categorization input', () => {
    const txn = makeTransaction({
      id: '1',
      description: 'AMAZON PURCHASE',
      amount: 1299,
      type: TransactionType.Debit,
      sourceType: SourceType.Bank,
      transactionSubType: 'purchase',
    });
    const result = toCategorizationInput(txn);
    expect(result.id).toBe('1');
    expect(result.description).toBe('AMAZON PURCHASE');
    expect(result.amount).toBe(1299);
    expect(result.type).toBe('debit');
    expect(result.sourceType).toBe(SourceType.Bank);
    expect(result.transactionSubType).toBe('purchase');
  });
});

describe('classification provenance', () => {
  it('carries unresolved review reasons and manual provenance into the existing pass', () => {
    const txn = makeTransaction({ transactionSubType: 'income' }).cloneWith({
      reviewReasons: ['classification_unresolved'],
      categorizedBy: 'manual' as import('@/models/CategorizedBy').CategorizedBy,
    });
    expect(toCategorizationInput(txn)).toMatchObject({
      categorizedBy: 'manual', reviewReasons: ['classification_unresolved'],
    });
  });
});
