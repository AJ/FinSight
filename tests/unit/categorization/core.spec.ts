import { describe, it, expect, vi, beforeEach } from 'vitest';
import '@/lib/categorization/categories'; // Register categories for real keyword matching
import { LLMError } from '@/lib/llm/types';

import {
  shouldSkipAICategorization,
  categorizeByKeywords,
  batchTransactions,
  packCategorizationBatches,
  runCategorizationCore,
} from '@/lib/categorization/core';

describe('shouldSkipAICategorization', () => {
  it('skips transfer category', () => {
    expect(shouldSkipAICategorization({ categoryId: 'transfer' })).toBe(true);
  });

  it('skips investment category', () => {
    expect(shouldSkipAICategorization({ categoryId: 'investment' })).toBe(true);
  });

  it('does not skip dining category', () => {
    expect(shouldSkipAICategorization({ categoryId: 'dining' })).toBe(false);
  });

  it('does not skip other category', () => {
    expect(shouldSkipAICategorization({ categoryId: 'other' })).toBe(false);
  });

  it('does not skip when categoryId is null', () => {
    expect(shouldSkipAICategorization({ categoryId: undefined })).toBe(false);
  });

  it('does not skip when categoryId is undefined', () => {
    expect(shouldSkipAICategorization({})).toBe(false);
  });
});

describe('categorizeByKeywords', () => {
  // Keyword matching is subtype-scoped. When a subtype is present it is used; when absent
  // (the LLM failure path, once classification is the subtype authority) the direction
  // default is inferred via defaultSubtype — debit → purchase, credit → income.

  it('categorizes swiggy as dining', () => {
    const result = categorizeByKeywords({ description: 'SWIGGY ORDER', amount: 350, type: 'debit', transactionSubType: 'purchase' });
    expect(result).toBe('dining');
  });

  it('categorizes food keyword as groceries (groceries before dining for purchase)', () => {
    // "food" is a groceries keyword; under the purchase subtype groceries is listed
    // before dining, so "SWIGGY FOOD ORDER" matches groceries via "food" first.
    const result = categorizeByKeywords({ description: 'SWIGGY FOOD ORDER', amount: 350, type: 'debit', transactionSubType: 'purchase' });
    expect(result).toBe('groceries');
  });

  it('categorizes Amazon as shopping', () => {
    const result = categorizeByKeywords({ description: 'AMAZON IN PURCHASE', amount: 1299, type: 'debit', transactionSubType: 'purchase' });
    expect(result).toBe('shopping');
  });

  it('categorizes unknown merchant as other', () => {
    const result = categorizeByKeywords({ description: 'XYZ MERCHANT ABC', amount: 500, type: 'debit', transactionSubType: 'purchase' });
    expect(result).toBe('other');
  });

  it('handles empty description', () => {
    const result = categorizeByKeywords({ description: '', amount: 100, type: 'debit', transactionSubType: 'purchase' });
    expect(result).toBe('other');
  });

  it('infers the subtype from direction when absent (LLM failure path)', () => {
    // No subtype supplied — the direction default (debit → purchase) is inferred via
    // defaultSubtype, so keyword matching still runs subtype-scoped instead of throwing.
    const result = categorizeByKeywords({ description: 'SWIGGY ORDER', amount: 350, type: 'debit' });
    expect(result).toBe('dining');
  });
});

describe('batchTransactions', () => {
  it('batches into groups of default size 20', () => {
    const txns = Array.from({ length: 45 }, (_, i) => ({ id: `txn${i}` }));
    const batches = batchTransactions(txns);
    expect(batches).toHaveLength(3);
    expect(batches[0]).toHaveLength(20);
    expect(batches[1]).toHaveLength(20);
    expect(batches[2]).toHaveLength(5);
  });

  it('uses custom batch size', () => {
    const txns = Array.from({ length: 10 }, (_, i) => ({ id: `txn${i}` }));
    const batches = batchTransactions(txns, 3);
    expect(batches).toHaveLength(4);
    expect(batches[0]).toHaveLength(3);
    expect(batches[3]).toHaveLength(1);
  });

  it('handles empty array', () => {
    expect(batchTransactions([])).toEqual([]);
  });

  it('handles fewer items than batch size', () => {
    const txns = [{ id: 'a' }, { id: 'b' }];
    const batches = batchTransactions(txns, 10);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(2);
  });
});

describe('packCategorizationBatches', () => {
  const transactions = Array.from({ length: 5 }, (_, i) => ({
    id: String(i + 1), description: `Transaction ${i + 1}`, amount: i + 1, type: 'debit' as const,
  }));

  it('packs in source order until the real-prompt budget rejects the next item', () => {
    const batches = packCategorizationBatches(transactions, 50, (batch) => batch.length <= 2);
    expect(batches.map((batch) => batch.map((transaction) => transaction.id))).toEqual([
      ['1', '2'], ['3', '4'], ['5'],
    ]);
  });

  it('keeps an individually oversized transaction isolated for local fallback', () => {
    const batches = packCategorizationBatches(transactions, 50, (batch) => batch.length === 1 && batch[0].id !== '3');
    expect(batches.map((batch) => batch.map((transaction) => transaction.id))).toEqual([
      ['1'], ['2'], ['3'], ['4'], ['5'],
    ]);
  });
});

describe('runCategorizationCore', () => {
  it('returns empty array for empty input', async () => {
    const result = await runCategorizationCore([], {
      generate: vi.fn(),
    });
    expect(result).toEqual([]);
  });

  it('returns empty array when all transactions are non-categorizable', async () => {
    const result = await runCategorizationCore(
      [{ id: '1', description: 'X', amount: 100, type: 'debit', categoryId: 'transfer' }],
      { generate: vi.fn() },
    );
    expect(result).toEqual([]);
  });

  it('calls LLM generator and parses results', async () => {
    const generate = vi.fn().mockResolvedValue(
      JSON.stringify([{ id: '1', category: 'dining', confidence: 0.9, source: 'ai' }])
    );

    const result = await runCategorizationCore(
      [{ id: '1', description: 'SWIGGY FOOD', amount: 350, type: 'debit', transactionSubType: 'purchase' }],
      { generate },
    );

    expect(generate).toHaveBeenCalled();
    expect(result).toHaveLength(1);
    expect(result[0].category).toBe('dining');
    expect(result[0].confidence).toBe(0.9);
    expect(result[0].source).toBe('ai');
  });

  it('falls back to keywords when LLM response has no matching ID', async () => {
    const generate = vi.fn().mockResolvedValue(
      JSON.stringify([{ id: 'wrong-id', category: 'dining', confidence: 0.9, source: 'ai' }])
    );

    const result = await runCategorizationCore(
      [{ id: '1', description: 'AMAZON PURCHASE', amount: 1299, type: 'debit', transactionSubType: 'purchase' }],
      { generate },
    );

    expect(result).toHaveLength(1);
    expect(result[0].source).toBe('keyword');
    expect(result[0].confidence).toBe(0.3);
    expect(result[0].category).toBe('shopping'); // Keyword fallback
  });

  it('falls back to keywords per-transaction when AI returns partial results', async () => {
    // AI returns results for id '1' but not for id '2' or '3'
    const generate = vi.fn().mockResolvedValue(
      JSON.stringify([{ id: '1', category: 'dining', confidence: 0.9, source: 'ai' }])
    );

    const result = await runCategorizationCore(
      [
        { id: '1', description: 'SWIGGY ORDER', amount: 350, type: 'debit', transactionSubType: 'purchase' },
        { id: '2', description: 'AMAZON PURCHASE', amount: 1299, type: 'debit', transactionSubType: 'purchase' },
        { id: '3', description: 'NETFLIX SUBSCRIPTION', amount: 649, type: 'debit', transactionSubType: 'purchase' },
      ],
      { generate },
    );

    expect(result).toHaveLength(3);
    // id '1' was returned by AI
    expect(result[0].id).toBe('1');
    expect(result[0].source).toBe('ai');
    expect(result[0].category).toBe('dining');
    // id '2' and '3' fell back to keyword categorization
    expect(result[1].id).toBe('2');
    expect(result[1].source).toBe('keyword');
    expect(result[1].confidence).toBe(0.3);
    expect(result[1].category).toBe('shopping');
    expect(result[2].id).toBe('3');
    expect(result[2].source).toBe('keyword');
    expect(result[2].confidence).toBe(0.3);
  });

  it('falls back to keywords when LLM throws', async () => {
    const generate = vi.fn().mockRejectedValue(new Error('LLM connection failed'));

    const result = await runCategorizationCore(
      [{ id: '1', description: 'AMAZON PURCHASE', amount: 1299, type: 'debit', transactionSubType: 'purchase' }],
      { generate },
    );

    expect(result).toHaveLength(1);
    expect(result[0].source).toBe('keyword');
    expect(result[0].confidence).toBe(0.3);
  });

  it('rethrows a cancellation instead of swallowing it into keyword fallback', async () => {
    // A user abort surfaces from the LLM client as kind 'cancelled'. The per-batch catch is for
    // resilience (LLM down → keyword fallback), but a cancellation is an explicit stop and must
    // propagate so the caller can abort the whole pipeline instead of completing on keywords.
    const generate = vi.fn().mockRejectedValue(new LLMError('request cancelled', 'cancelled'));

    await expect(
      runCategorizationCore(
        [{ id: '1', description: 'AMAZON PURCHASE', amount: 1299, type: 'debit', transactionSubType: 'purchase' }],
        { generate },
      ),
    ).rejects.toBeInstanceOf(LLMError);
  });

  it('still falls back to keywords for a non-cancel LLM error', async () => {
    // Regression guard: only cancellations rethrow. Genuine LLM failures keep degrading to
    // keyword categorization so the user still gets a result.
    const generate = vi.fn().mockRejectedValue(new LLMError('malformed JSON', 'invalid-response'));

    const result = await runCategorizationCore(
      [{ id: '1', description: 'AMAZON PURCHASE', amount: 1299, type: 'debit', transactionSubType: 'purchase' }],
      { generate },
    );

    expect(result).toHaveLength(1);
    expect(result[0].source).toBe('keyword');
  });

  it('calls onProgress callback', async () => {
    const onProgress = vi.fn();
    const generate = vi.fn().mockResolvedValue('[]');

    await runCategorizationCore(
      [{ id: '1', description: 'X', amount: 100, type: 'debit', transactionSubType: 'purchase' }],
      { generate, onProgress },
    );

    expect(onProgress).toHaveBeenCalled();
  });
});

// ── Keyword-fallback observability (fix 1) ─────────────────────────────────────
// A row falling to the keyword fallback inside a SUCCEEDED batch was previously
// silent — the obs-4 CC-payment investigation couldn't see why the row degraded.
// The fallback must now log every occurrence.

vi.mock('@/lib/utils/debug', () => ({
  debugLog: vi.fn(),
  debugError: vi.fn(),
}));

import { debugLog } from '@/lib/utils/debug';

describe('keyword fallback logging', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('logs when a successful batch omits a row and the keyword fallback catches it', async () => {
    // The model answers only id 2; row 1 must fall to the fallback AND be logged.
    const generate = vi.fn().mockResolvedValue(
      JSON.stringify([{ id: '2', category: 'dining', confidence: 0.9 }]),
    );

    const result = await runCategorizationCore(
      [
        { id: '1', description: 'AMAZON PURCHASE', amount: 1299, type: 'debit', transactionSubType: 'purchase' },
        { id: '2', description: 'SWIGGY ORDER', amount: 350, type: 'debit', transactionSubType: 'purchase' },
      ],
      { generate },
    );

    expect(result).toHaveLength(2);
    expect(result[0].source).toBe('keyword');
    expect(result[1].source).toBe('ai');

    expect(debugLog).toHaveBeenCalledWith(
      'Categorizer',
      '[KEYWORD FALLBACK] batch succeeded but the model returned no valid entry for this row — keyword guess applied',
      expect.objectContaining({ id: '1', keywordCategory: 'shopping' }),
    );
  });

  it('does not log a fallback for rows the model answered', async () => {
    const generate = vi.fn().mockResolvedValue(
      JSON.stringify([{ id: '1', category: 'dining', confidence: 0.9 }]),
    );

    await runCategorizationCore(
      [{ id: '1', description: 'SWIGGY ORDER', amount: 350, type: 'debit', transactionSubType: 'purchase' }],
      { generate },
    );

    const fallbackLogs = (debugLog as ReturnType<typeof vi.fn>).mock.calls.filter(
      (call) => String(call[1]).includes('KEYWORD FALLBACK'),
    );
    expect(fallbackLogs).toHaveLength(0);
  });
});
