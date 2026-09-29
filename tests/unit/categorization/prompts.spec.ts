import { describe, it, expect } from 'vitest';
import {
  buildCategorizationPrompt,
  CATEGORIZATION_SYSTEM_PROMPT,
  parseCategorizationResponse,
  normalizeCategoryId,
  CATEGORIZATION_SCHEMA,
} from '@/lib/categorization/prompts';
import { DEFAULT_CATEGORIES } from '@/lib/categorization/categories';
import { SourceType } from '@/types';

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
      { id: '1', description: 'NETFLIX', amount: 15, type: 'debit' as const, transactionSubType: 'debt_payment' as const },
    ];
    const result = buildCategorizationPrompt(transactions);
    expect(result).not.toContain('"transactionSubType":"debt_payment"');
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

  it('falls back to normalized description when merchant is empty', () => {
    const transactions = [
      { id: '1', description: 'NETFLIX SUBSCRIPTION', amount: 15, type: 'debit' as const, merchant: '' },
    ];
    const result = buildCategorizationPrompt(transactions);
    // merchant is empty string → fallback to normalizeMerchantName(description) = "Netflix"
    expect(result).toContain('"merchant":"Netflix"');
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

describe('parseCategorizationResponse', () => {
  it('parses valid JSON array', () => {
    const response = JSON.stringify([{ id: '1', category: 'dining', confidence: 0.9 }]);
    const result = parseCategorizationResponse(response);
    expect(result).toHaveLength(1);
    expect(result[0].category).toBe('dining');
    expect(result[0].confidence).toBe(0.9);
    expect(result[0].source).toBe('ai');
  });

  it('parses markdown code block', () => {
    const response = '```json\n[{"id":"1","category":"dining","confidence":0.9}]\n```';
    const result = parseCategorizationResponse(response);
    expect(result).toHaveLength(1);
    expect(result[0].category).toBe('dining');
  });

  it('fixes trailing commas', () => {
    const response = '[{"id":"1","category":"dining",}]';
    const result = parseCategorizationResponse(response);
    expect(result).toHaveLength(1);
  });

  it('returns empty on total failure', () => {
    const response = 'not json at all';
    expect(parseCategorizationResponse(response)).toEqual([]);
  });

  it('normalizes category aliases', () => {
    const response = JSON.stringify([{ id: '1', category: 'bill_payment', confidence: 0.9 }]);
    const result = parseCategorizationResponse(response);
    expect(result[0].category).toBe('bills');
  });

  it('maps invalid categories to other', () => {
    // normalizeCategoryId maps unknown categories to 'other' which IS valid
    const response = JSON.stringify([{ id: '1', category: 'nonexistent_cat', confidence: 0.9 }]);
    const result = parseCategorizationResponse(response);
    expect(result).toHaveLength(1);
    expect(result[0].category).toBe('other');
  });

  it('defaults to 0.2 confidence when missing', () => {
    const response = JSON.stringify([{ id: '1', category: 'other' }]);
    const result = parseCategorizationResponse(response);
    expect(result[0].confidence).toBe(0.2);
  });

  it('extracts JSON array from surrounding text', () => {
    const response = `Here are the categorizations:
[{"id":"1","category":"dining","confidence":0.9}]
Hope this helps!`;
    const result = parseCategorizationResponse(response);
    expect(result).toHaveLength(1);
    expect(result[0].category).toBe('dining');
    expect(result[0].confidence).toBe(0.9);
  });

  it('handles string confidence value', () => {
    const response = JSON.stringify([{ id: '1', category: 'dining', confidence: '0.85' }]);
    const result = parseCategorizationResponse(response);
    expect(result[0].confidence).toBe(0.85);
    expect(result[0].source).toBe('ai');
  });

  it('handles out-of-range string confidence as keyword source', () => {
    const response = JSON.stringify([{ id: '1', category: 'dining', confidence: '1.5' }]);
    const result = parseCategorizationResponse(response);
    expect(result[0].confidence).toBe(0.2);
    expect(result[0].source).toBe('keyword');
  });

  it('handles non-numeric string confidence as keyword source', () => {
    const response = JSON.stringify([{ id: '1', category: 'dining', confidence: 'high' }]);
    const result = parseCategorizationResponse(response);
    expect(result[0].confidence).toBe(0.2);
    expect(result[0].source).toBe('keyword');
  });

  it('carries transactionSubType through when canonical', () => {
    const response = JSON.stringify([{ id: '1', category: 'transfer', transactionSubType: 'self_transfer', confidence: 0.5 }]);
    const result = parseCategorizationResponse(response);
    expect(result[0].transactionSubType).toBe('self_transfer');
  });

  it('drops a non-canonical transactionSubType', () => {
    const response = JSON.stringify([{ id: '1', category: 'other', transactionSubType: 'emi', confidence: 0.5 }]);
    const result = parseCategorizationResponse(response);
    expect(result[0].transactionSubType).toBeUndefined();
  });

  it('leaves transactionSubType absent and confidence untouched when the model omits it', () => {
    const response = JSON.stringify([{ id: '1', category: 'dining', confidence: 0.9 }]);
    const result = parseCategorizationResponse(response);
    expect(result[0].transactionSubType).toBeUndefined();
    expect(result[0].confidence).toBe(0.9);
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

  it('maps partial alias', () => {
    expect(normalizeCategoryId('insurance_payment')).toBe('insurance');
  });

  it('returns other for unknown category', () => {
    expect(normalizeCategoryId('completely_made_up')).toBe('other');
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

  it('does NOT fuzzy-match a short token inside an alias (seminar is not a loan)', () => {
    // Bidirectional substring matching was removed. "seminar" used to contain the
    // "emi" alias and misroute an education expense to "loans"; it now falls to "other".
    expect(normalizeCategoryId('seminar')).toBe('other');
  });

  it('does NOT fuzzy-match a short token inside an alias (livestocks is not investment)', () => {
    // "livestocks" used to contain "stocks" and misroute a purchase to "investment".
    expect(normalizeCategoryId('livestocks')).toBe('other');
  });

  it('does not fuzzy-match a bare prefix ("bill" is ambiguous, not "bills")', () => {
    // With substring matching gone, "bill" is no longer pulled into "bills". Only the
    // exact aliases (bill_payment, bill-pay, billpay) map to "bills".
    expect(normalizeCategoryId('bill')).toBe('other');
  });

  it('does not fuzzy-match a hyphenated near-miss ("bill-payment" → other)', () => {
    // Only the exact alias "bill-pay" maps to "bills"; "bill-payment" does not.
    expect(normalizeCategoryId('bill-payment')).toBe('other');
  });

  it('"transfer_in" returns "other" when no partial alias matches', () => {
    const result = normalizeCategoryId('transfer_in');
    expect(result).toBe('other');
  });

  it('"bank" maps via partial match to first matching alias', () => {
    // "bank_transfer" maps to "other" (transfer variants no longer map to excluded "transfer").
    // "bank_transfer".includes("bank") → true, so result is "other".
    const result = normalizeCategoryId('bank');
    expect(result).toBe('other');
  });

  it('category with spaces converts to underscores before matching', () => {
    // "bill payment" → "bill_payment" → exact alias match → "bills"
    const result = normalizeCategoryId('bill payment');
    expect(result).toBe('bills');
  });
});

describe('CATEGORIZATION_SCHEMA', () => {
  it('is an array whose items constrain category to the registry IDs', () => {
    expect(CATEGORIZATION_SCHEMA.type).toBe('array');
    expect(CATEGORIZATION_SCHEMA.items?.properties?.category?.enum).toEqual(
      DEFAULT_CATEGORIES.map((c) => c.id),
    );
    expect(CATEGORIZATION_SCHEMA.items?.required).toEqual(['id', 'category', 'confidence', 'transactionSubType']);
    expect(CATEGORIZATION_SCHEMA.items?.additionalProperties).toBe(true);
  });
});

describe('categorization prompt skeleton (restored)', () => {
  it('includes the "Return ONLY the JSON array" boilerplate', () => {
    const p = buildCategorizationPrompt([
      { id: '1', description: 'x', amount: 1, type: 'debit' },
    ]);
    expect(p).toContain('Return ONLY the JSON array');
  });

  it('carries the self_transfer ownership guidance (semantic, not shape)', () => {
    const p = buildCategorizationPrompt([
      { id: '1', description: 'x', amount: 1, type: 'debit' },
    ]);
    expect(p).toContain('self_transfer');
    expect(p).toContain('transactionSubType');
  });
});

// ── Invalid-entry drop observability (fix 1) ───────────────────────────────────
// Entries failing validation were silently filtered, making model-response loss
// (unknown category, bad confidence, empty id) undiagnosable. Every drop logs.

import { vi, beforeEach } from 'vitest';
import { debugLog } from '@/lib/utils/debug';

vi.mock('@/lib/utils/debug', () => ({
  debugLog: vi.fn(),
  debugError: vi.fn(),
}));

describe('invalid-entry drop logging', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('coerces an unknown category to other — KEPT, not dropped, not logged (documented behavior)', () => {
    // normalizeResult maps unknown categories to 'other' BEFORE validation runs,
    // so isValidResult's category check never fires for them. A garbage category
    // therefore surfaces as 'other' at the model's own confidence — this test
    // pins that (surprising) behavior so it is at least a known quantity.
    const response = JSON.stringify([
      { id: '1', category: 'dining', confidence: 0.9 },
      { id: '2', category: 'not_a_real_category', confidence: 0.9 },
    ]);

    const results = parseCategorizationResponse(response);

    expect(results).toHaveLength(2);
    expect(results[1].category).toBe('other');
    expect(results[1].id).toBe('2');
    expect(
      (debugLog as ReturnType<typeof vi.fn>).mock.calls.some((call) =>
        String(call[1]).includes('INVALID ENTRY DROPPED'),
      ),
    ).toBe(false);
  });

  it('drops and LOGS an entry with an empty id', () => {
    const response = JSON.stringify([
      { id: '', category: 'dining', confidence: 0.9 },
    ]);

    const results = parseCategorizationResponse(response);

    expect(results).toHaveLength(0);
    expect(
      (debugLog as ReturnType<typeof vi.fn>).mock.calls.some((call) =>
        String(call[1]).includes('INVALID ENTRY DROPPED'),
      ),
    ).toBe(true);
  });

  it('does NOT log a drop for fully valid entries (negative case)', () => {
    const response = JSON.stringify([
      { id: '1', category: 'dining', confidence: 0.9 },
      { id: '2', category: 'other', confidence: 0.2 },
    ]);

    const results = parseCategorizationResponse(response);

    expect(results).toHaveLength(2);
    expect(
      (debugLog as ReturnType<typeof vi.fn>).mock.calls.some((call) =>
        String(call[1]).includes('INVALID ENTRY DROPPED'),
      ),
    ).toBe(false);
  });

  it('normalizes a known alias without dropping it (kept, not logged)', () => {
    // "cc_payment" is an alias the alias table maps to cc_bill_payment —
    // normalization maps it, the entry survives, and no drop log fires.
    const response = JSON.stringify([
      { id: '1', category: 'cc_payment', confidence: 0.9 },
    ]);

    const results = parseCategorizationResponse(response);

    expect(results).toHaveLength(1);
    expect(results[0].category).toBe('cc_bill_payment');
    expect(
      (debugLog as ReturnType<typeof vi.fn>).mock.calls.some((call) =>
        String(call[1]).includes('INVALID ENTRY DROPPED'),
      ),
    ).toBe(false);
  });
});
