import { describe, expect, it } from 'vitest';
import { CATEGORIZATION_SYSTEM_PROMPT, parseCategorizationResponse } from '@/lib/categorization/prompts';
import { categoriesFor } from '@/lib/classification/subtypeCategories';
import { TRANSACTION_SUB_TYPES } from '@/models/Transaction';

describe('classification subtype/category prompt contract', () => {
  it('publishes every permitted pairing from the authoritative registry', () => {
    for (const subtype of TRANSACTION_SUB_TYPES) {
      expect(CATEGORIZATION_SYSTEM_PROMPT).toContain(
        `- transactionSubType "${subtype}": category ${categoriesFor(subtype).map(category => `"${category.id}"`).join(', ')}`,
      );
    }
  });

  it('does not silently treat the fees category as a subtype', () => {
    const result = parseCategorizationResponse(JSON.stringify([
      { id: 'fee', transactionSubType: 'fees', category: 'fees', confidence: 0.95 },
    ]));
    expect(result[0].transactionSubType).toBeUndefined();
    expect(result[0].category).toBe('fees');
  });
});
