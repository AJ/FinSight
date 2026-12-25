import { describe, expect, it } from 'vitest';
import { CATEGORIZATION_SYSTEM_PROMPT } from '@/lib/categorization/prompts';
import { validateCategorizationBatchResponse } from '@/lib/categorization/batchContract';
import { categoriesFor } from '@/lib/classification/subtypeCategories';
import { TRANSACTION_SUB_TYPES } from '@/models/Transaction';
import { TransactionType } from '@/models/TransactionType';
import { SourceType } from '@/models/SourceType';

describe('classification subtype/category prompt contract', () => {
  it('publishes every permitted pairing from the authoritative registry', () => {
    const published = CATEGORIZATION_SYSTEM_PROMPT.split('\n').filter(line => line.startsWith('- sourceType "'));
    const expected: string[] = [];
    for (const source of [SourceType.Bank, SourceType.CreditCard]) {
      for (const direction of [TransactionType.Debit, TransactionType.Credit]) {
        for (const subtype of TRANSACTION_SUB_TYPES) {
          const categories = categoriesFor(subtype, direction, source);
          if (categories.length) {
            expected.push(`- sourceType "${source}", direction "${direction}", transactionSubType "${subtype}": category ${categories.map(category => `"${category.id}"`).join(', ')}`);
          }
        }
      }
    }
    expect(published).toEqual(expected);
    expect(published).toContain('- sourceType "bank", direction "debit", transactionSubType "debt": category "cc_bill_payment", "loans"');
    expect(published).toContain('- sourceType "credit_card", direction "credit", transactionSubType "debt": category "cc_bill_payment", "loans"');
    expect(published).toContain('- sourceType "credit_card", direction "debit", transactionSubType "debt": category "loans"');
    expect(published).toContain('- sourceType "bank", direction "credit", transactionSubType "debt": category "loans"');
    expect(published).not.toContain('- sourceType "credit_card", direction "credit", transactionSubType "income": category "income"');
    expect(published).toContain('- sourceType "credit_card", direction "credit", transactionSubType "investment": category "investment", "loans", "dividends"');
  });

  it('uses row source rather than statement context and requires evidence for reversals', () => {
    expect(CATEGORIZATION_SYSTEM_PROMPT).toContain("Statement context must not override the row's source");
    expect(CATEGORIZATION_SYSTEM_PROMPT).toContain('Only an explicitly identified reversal');
    expect(CATEGORIZATION_SYSTEM_PROMPT).toContain('Never change direction');
  });

  it('does not silently treat the fees category as a subtype', () => {
    const result = validateCategorizationBatchResponse(JSON.stringify({
      fee: { classificationStatus:'resolved', transactionSubType:'fees', category:'fees', confidence:0.95 },
    }), [{ id:'fee', amount:25, description:'Annual fee', type:'debit', sourceType:SourceType.CreditCard }]);
    expect(result.issues.get('fee')?.kind).toBe('invalid');
    expect(result.results.size).toBe(0);
  });
});
