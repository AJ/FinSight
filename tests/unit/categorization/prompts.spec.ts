import { describe, expect, it } from 'vitest';
import {
  buildCategorizationPrompt,
  CATEGORIZATION_SYSTEM_PROMPT,
  normalizeCategoryId,
} from '@/lib/categorization/prompts';
import { DEFAULT_CATEGORIES } from '@/lib/categorization/categories';
import { SourceType } from '@/types';
import { TransactionType } from '@/models/TransactionType';
import { TRANSACTION_SUB_TYPES } from '@/models/Transaction';
import { categoriesFor } from '@/lib/classification/subtypeCategories';
import { buildCategorizationSchema } from '@/lib/categorization/batchContract';

describe('direction-constrained classification instructions', () => {
  it('advertises exactly the combinations permitted by the shared classification authority', () => {
    const advertised = CATEGORIZATION_SYSTEM_PROMPT.split('\n').filter(line => line.startsWith('- sourceType '));
    const expected = [SourceType.Bank, SourceType.CreditCard].flatMap(source =>
      [TransactionType.Debit, TransactionType.Credit].flatMap(direction =>
        TRANSACTION_SUB_TYPES.flatMap(subtype => {
          const categories = categoriesFor(subtype, direction, source);
          return categories.length ? [
            `- sourceType "${source}", direction "${direction}", transactionSubType "${subtype}": category ${categories.map(category => `"${category.id}"`).join(', ')}`,
          ] : [];
        })));
    expect(advertised).toEqual(expected);
    expect(advertised.some(line => line.includes('direction "credit", transactionSubType "purchase"'))).toBe(false);
    expect(advertised.some(line => line.includes('sourceType "credit_card", direction "credit", transactionSubType "refund"'))).toBe(true);
  });

  it('limits merchant-purchase guidance to debits without forcing all merchant credits into refunds', () => {
    expect(CATEGORIZATION_SYSTEM_PROMPT).toContain("FIRST use the row's recorded sourceType and direction");
    expect(CATEGORIZATION_SYSTEM_PROMPT).toContain('NOT permission to use every subtype for every row');
    expect(CATEGORIZATION_SYSTEM_PROMPT).toContain('For a DEBIT representing goods or services');
    expect(CATEGORIZATION_SYSTEM_PROMPT).toContain('For a CREDIT from a merchant, purchase is not permitted');
    expect(CATEGORIZATION_SYSTEM_PROMPT).toContain('A merchant name alone does not prove a refund');
    expect(CATEGORIZATION_SYSTEM_PROMPT).not.toContain('or any description of goods/services means purchase');
  });
});

describe('dividend category normalization', () => {
  it('preserves dividend receipts as Dividends rather than capital proceeds', () => {
    expect(normalizeCategoryId('dividend')).toBe('dividends');
  });

  it('advertises the status contract in both prompts and schema', () => {
    expect(CATEGORIZATION_SYSTEM_PROMPT).toContain('purpose cannot be established');
    expect(buildCategorizationPrompt([])).toContain('"classificationStatus":"unresolved"');
    const schema = buildCategorizationSchema([{ id: 'row', description: 'Receipt', amount: 1, type: 'credit', sourceType: SourceType.Bank }]);
    expect(schema.properties?.row.anyOf?.at(-1)?.properties?.classificationStatus?.enum).toEqual(['unresolved']);
  });
});

describe('buildCategorizationPrompt', () => {
  it('includes all transaction descriptions', () => {
    const txns = [
      { id: '1', description: 'AMAZON', amount: 1299, type: 'debit' as const },
      { id: '2', description: 'SWIGGY', amount: 350, type: 'debit' as const },
      { id: '3', description: 'SALARY', amount: 50000, type: 'credit' as const },
    ];
    const result = buildCategorizationPrompt(txns);
    expect(result).toContain('AMAZON');
    expect(result).toContain('SWIGGY');
    expect(result).toContain('SALARY');
  });

  it('includes statement type context for credit card', () => {
    const txns = [{ id: '1', description: 'AMAZON', amount: 1299, type: 'debit' as const }];
    const result = buildCategorizationPrompt(txns, 'credit_card');
    expect(result).toContain('Credit Card');
  });

  it('includes statement type context for bank', () => {
    const txns = [{ id: '1', description: 'AMAZON', amount: 1299, type: 'debit' as const }];
    const result = buildCategorizationPrompt(txns, 'bank');
    expect(result).toContain('Bank');
  });

  it('category IDs live in the system message, not the user prompt', () => {
    // The taxonomy moved to CATEGORIZATION_SYSTEM_PROMPT (the system message); the user
    // prompt built here carries only the transaction batch + output-format note.
    const txns = [{ id: '1', description: 'AMAZON', amount: 1299, type: 'debit' as const }];
    const userPrompt = buildCategorizationPrompt(txns);
    expect(CATEGORIZATION_SYSTEM_PROMPT).toContain('"groceries"');
    expect(CATEGORIZATION_SYSTEM_PROMPT).toContain('"dining"');
    expect(CATEGORIZATION_SYSTEM_PROMPT).toContain('"shopping"');
    expect(userPrompt).not.toContain('"groceries"');
  });

  it('includes sourceType in payload when present', () => {
    const transactions = [
      { id: '1', description: 'AMAZON', amount: 100, type: 'debit' as const, sourceType: SourceType.Bank },
    ];
    const result = buildCategorizationPrompt(transactions);
    expect(result).toContain('"sourceType":"bank"');
  });

  it('does NOT echo the input transactionSubType — the model decides it now', () => {
    // Classification is the subtype authority: the prompt no longer passes subtype as a hint.
    // It asks the model to OUTPUT transactionSubType. The per-transaction payload must not
    // carry the input subtype value.
    const transactions = [
      { id: '1', description: 'NETFLIX', amount: 15, type: 'debit' as const, transactionSubType: 'debt' as const },
    ];
    const result = buildCategorizationPrompt(transactions);
    expect(result).not.toContain('"transactionSubType":"debt"');
  });

  it('omits sourceType from transaction payload when not provided', () => {
    const transactions = [
      { id: '1', description: 'AMAZON', amount: 100, type: 'debit' as const },
    ];
    const result = buildCategorizationPrompt(transactions);
    // The system prompt mentions "sourceType" in its rules, so we only check the JSON payload portion
    const payloadMatch = result.match(/\{[^}]*"id":"1"[^}]*\}/);
    expect(payloadMatch).toBeTruthy();
    expect(payloadMatch![0]).not.toContain('sourceType');
  });

  it('omits absent merchant without inventing a brand from the description', () => {
    const transactions = [
      { id: '1', description: 'NETFLIX SUBSCRIPTION', amount: 15, type: 'debit' as const, merchant: '' },
    ];
    const result = buildCategorizationPrompt(transactions);
    expect(result).not.toContain('"merchant":');
    expect(result).toContain('"description":"NETFLIX SUBSCRIPTION"');
  });

  it('handles empty transaction array', () => {
    const result = buildCategorizationPrompt([]);
    // Empty array produces "[\n  \n]" not "[]", so check the prompt is valid and has an empty list
    expect(result).toContain('Categorize these transactions');
    expect(result).toBeDefined();
  });

  it('normalizes direction using normalizeTransactionType', () => {
    const transactions = [
      { id: '1', description: 'SALARY', amount: 50000, type: 'income' as const },
    ];
    const result = buildCategorizationPrompt(transactions);
    // 'income' should be normalized to 'credit' direction
    expect(result).toContain('"direction":"credit"');
  });
});

describe('normalizeCategoryId', () => {
  it('returns canonical ID for valid category', () => {
    expect(normalizeCategoryId('groceries')).toBe('groceries');
    expect(normalizeCategoryId('dining')).toBe('dining');
    expect(normalizeCategoryId('shopping')).toBe('shopping');
  });

  it('maps alias to canonical', () => {
    expect(normalizeCategoryId('bill_payment')).toBe('bills');
    expect(normalizeCategoryId('salary')).toBe('income');
    expect(normalizeCategoryId('crypto')).toBe('investment');
  });

  it('maps the exact insurance alias', () => {
    expect(normalizeCategoryId('insurance_payment')).toBe('insurance');
  });

  it('rejects unknown categories', () => {
    expect(normalizeCategoryId('completely_made_up')).toBeUndefined();
  });

  it('is case-insensitive', () => {
    expect(normalizeCategoryId('BILL_PAYMENT')).toBe('bills');
    expect(normalizeCategoryId('Dining')).toBe('dining');
  });

  it('handles whitespace', () => {
    expect(normalizeCategoryId('  groceries  ')).toBe('groceries');
  });

  it('normalizes underscores and hyphens', () => {
    expect(normalizeCategoryId('bill-pay')).toBe('bills');
  });

  it.each(['other_category', 'seminar', 'livestocks', 'bill', 'bill-payment', 'transfer_in', 'bank', 'wire_transfer'])(
    'does not assign a category for the unrecognized label %s', label => {
      expect(normalizeCategoryId(label)).toBeUndefined();
    });

  it('distinguishes an explicit Other from an unrecognized label', () => {
    expect(normalizeCategoryId('other')).toBe('other');
    expect(normalizeCategoryId('bill payments')).toBe('bills');
  });

  it('category with spaces converts to underscores before matching', () => {
    // "bill payment" → "bill_payment" → exact alias match → "bills"
    const result = normalizeCategoryId('bill payment');
    expect(result).toBe('bills');
  });
});

describe('batch categorization schema', () => {
  it('requires the requested IDs and forbids extra keys', () => {
    const schema = buildCategorizationSchema([{ id: 'row', description: 'Purchase', amount: 1, type: 'debit', sourceType: SourceType.Bank }]);
    expect(schema.type).toBe('object');
    expect(schema.required).toEqual(['row']);
    expect(schema.additionalProperties).toBe(false);
    const categories = schema.properties?.row.anyOf?.flatMap(branch => branch.properties?.category?.enum ?? []) ?? [];
    expect(categories.every(id => DEFAULT_CATEGORIES.some(category => category.id === id))).toBe(true);
  });
});

describe('categorization prompt skeleton (restored)', () => {
  it('requests only the keyed JSON object', () => {
    const p = buildCategorizationPrompt([
      { id: '1', description: 'x', amount: 1, type: 'debit' },
    ]);
    expect(p).toContain('Return ONLY the JSON object');
    expect(p).not.toContain('Return a JSON array');
  });

  it('carries the self_transfer ownership guidance (semantic, not shape)', () => {
    const p = buildCategorizationPrompt([
      { id: '1', description: 'x', amount: 1, type: 'debit' },
    ]);
    expect(p).toContain('self_transfer');
    expect(p).toContain('transactionSubType');
  });
});
