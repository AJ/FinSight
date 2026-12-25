import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import '@/lib/categorization/categories'; // Register categories for real keyword matching
import { CategorizedBy } from '@/models/CategorizedBy';
import { SourceType } from '@/models/SourceType';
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
    expect(shouldSkipAICategorization({ categoryId: 'transfer', transactionSubType: 'self_transfer', categorizedBy: CategorizedBy.Manual })).toBe(true);
  });

  it('skips investment category', () => {
    expect(shouldSkipAICategorization({ categoryId: 'investment', transactionSubType: 'investment', categorizedBy: CategorizedBy.Rule })).toBe(true);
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

describe('unresolved classification in the existing pass', () => {
  it('does not skip extracted/default Investment or Transfer categories', () => {
    expect(shouldSkipAICategorization({ categoryId: 'investment', transactionSubType: 'investment' })).toBe(false);
    expect(shouldSkipAICategorization({ categoryId: 'transfer', categorizedBy: CategorizedBy.AI, transactionSubType: 'self_transfer' })).toBe(false);
    expect(shouldSkipAICategorization({ categoryId: 'investment', categorizedBy: CategorizedBy.Manual, transactionSubType: 'investment', reviewReasons: ['subtype_inferred'] })).toBe(false);
  });

  it('retains requested unresolved IDs without keyword guesses or extra requests', async () => {
    const generate = vi.fn().mockResolvedValue(JSON.stringify({
      u: { classificationStatus: 'unresolved', reason: 'Receipt purpose is unknown' },
      r: { classificationStatus: 'resolved', transactionSubType: 'investment', category: 'loans', confidence: 0.9 },
      foreign: { classificationStatus: 'unresolved' },
    }));
    const result = await runCategorizationCore([
      { sourceType: SourceType.Bank, id: 'u', description: 'Unspecified receipt', amount: 100, type: 'credit' },
      { sourceType: SourceType.Bank, id: 'r', description: 'Loan repayment received', amount: 200, type: 'credit' },
      { sourceType: SourceType.Bank, id: 'missing', description: 'Unknown', amount: 300, type: 'debit' },
    ], { generate });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(result.map(entry => entry.id)).toEqual(['u', 'r', 'missing']);
    expect(result[0]).toEqual({ id: 'u', classificationStatus: 'unresolved', reason: 'Receipt purpose is unknown', source: 'ai' });
    expect(result[1]).toMatchObject({ transactionSubType: 'investment', category: 'loans' });
    expect(result[2]).toMatchObject({ source: 'keyword' });
  });

  it('does not reclassify a previously unresolved row', async () => {
    const generate = vi.fn();
    expect(await runCategorizationCore([
      { sourceType: SourceType.Bank, id: 'u', description: 'Receipt', amount: 100, type: 'credit', reviewReasons: ['classification_unresolved'] },
    ], { generate })).toEqual([]);
    expect(generate).not.toHaveBeenCalled();
  });
});

describe('categorizeByKeywords', () => {
  it('does not select a bill-payment category forbidden for the source/direction', () => {
    expect(categorizeByKeywords({ description: 'CC BILL PAYMENT', amount: 100, type: 'debit', transactionSubType: 'debt', sourceType: SourceType.CreditCard })).toBe('loans');
    expect(categorizeByKeywords({ description: 'CC BILL PAYMENT', amount: 100, type: 'credit', transactionSubType: 'debt', sourceType: SourceType.Bank })).toBe('loans');
  });

  it('returns only a fallback placeholder when source or a permitted category is absent', () => {
    expect(categorizeByKeywords({ description: 'GROCERY STORE', amount: 100, type: 'debit', transactionSubType: 'purchase' })).toBe('other');
    expect(categorizeByKeywords({ description: 'SALARY', amount: 100, type: 'credit', transactionSubType: 'income', sourceType: SourceType.CreditCard })).toBe('other');
  });
  // Keyword matching is subtype-scoped. When a subtype is present it is used; when absent
  // (the LLM failure path, once classification is the subtype authority) the direction
  // default is inferred via defaultSubtype — debit → purchase, credit → income.

  it('categorizes swiggy as dining', () => {
    const result = categorizeByKeywords({ sourceType: SourceType.Bank, description: 'SWIGGY ORDER', amount: 350, type: 'debit', transactionSubType: 'purchase' });
    expect(result).toBe('dining');
  });

  it('categorizes food keyword as groceries (groceries before dining for purchase)', () => {
    // "food" is a groceries keyword; under the purchase subtype groceries is listed
    // before dining, so "SWIGGY FOOD ORDER" matches groceries via "food" first.
    const result = categorizeByKeywords({ sourceType: SourceType.Bank, description: 'SWIGGY FOOD ORDER', amount: 350, type: 'debit', transactionSubType: 'purchase' });
    expect(result).toBe('groceries');
  });

  it('categorizes Amazon as shopping', () => {
    const result = categorizeByKeywords({ sourceType: SourceType.Bank, description: 'AMAZON IN PURCHASE', amount: 1299, type: 'debit', transactionSubType: 'purchase' });
    expect(result).toBe('shopping');
  });

  it('categorizes unknown merchant as other', () => {
    const result = categorizeByKeywords({ sourceType: SourceType.Bank, description: 'XYZ MERCHANT ABC', amount: 500, type: 'debit', transactionSubType: 'purchase' });
    expect(result).toBe('other');
  });

  it('handles empty description', () => {
    const result = categorizeByKeywords({ sourceType: SourceType.Bank, description: '', amount: 100, type: 'debit', transactionSubType: 'purchase' });
    expect(result).toBe('other');
  });

  it('infers the subtype from direction when absent (LLM failure path)', () => {
    // No subtype supplied — the direction default (debit → purchase) is inferred via
    // defaultSubtype, so keyword matching still runs subtype-scoped instead of throwing.
    const result = categorizeByKeywords({ sourceType: SourceType.Bank, description: 'SWIGGY ORDER', amount: 350, type: 'debit' });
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

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid batch size %s before iterating',
    (batchSize) => {
      // An empty input lets this assertion fail promptly even if the guard is removed.
      expect(() => batchTransactions([], batchSize)).toThrow(RangeError);
    },
  );

  it('handles fewer items than batch size', () => {
    const txns = [{ id: 'a' }, { id: 'b' }];
    const batches = batchTransactions(txns, 10);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(2);
  });
});

function keyed(rows: Array<{ id: string; category: string; confidence: number; transactionSubType?: string; source?: string }>) {
  return JSON.stringify(Object.fromEntries(rows.map(({ id, category, confidence, transactionSubType }) =>
    [id, { classificationStatus: 'resolved', transactionSubType: transactionSubType ?? 'purchase', category, confidence }])));
}

describe('packCategorizationBatches', () => {
  const transactions = Array.from({ length: 5 }, (_, i) => ({
    id: String(i + 1), description: `Transaction ${i + 1}`, amount: i + 1, type: 'debit' as const,
  }));

  it('rejects an invalid maximum when using a prompt-fit check', () => {
    expect(() => Array.from(packCategorizationBatches(transactions, 0, () => true))).toThrow(RangeError);
  });

  it('packs in source order until the real-prompt budget rejects the next item', () => {
    const batches = Array.from(packCategorizationBatches(transactions, 50, (batch) => batch.length <= 2));
    expect(batches.map((batch) => batch.map((transaction) => transaction.id))).toEqual([
      ['1', '2'], ['3', '4'], ['5'],
    ]);
  });

  it('keeps an individually oversized transaction isolated for local fallback', () => {
    const batches = Array.from(packCategorizationBatches(transactions, 50, (batch) => batch.length === 1 && batch[0].id !== '3'));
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
      [{ sourceType: SourceType.Bank, id: '1', description: 'X', amount: 100, type: 'debit', categoryId: 'transfer', transactionSubType: 'self_transfer', categorizedBy: CategorizedBy.Manual }],
      { generate: vi.fn() },
    );
    expect(result).toEqual([]);
  });

  it('calls LLM generator and parses results', async () => {
    const generate = vi.fn().mockResolvedValue(
      keyed([{ id: '1', transactionSubType: 'purchase', category: 'dining', confidence: 0.9, source: 'ai' }])
    );

    const result = await runCategorizationCore(
      [{ sourceType: SourceType.Bank, id: '1', description: 'SWIGGY FOOD', amount: 350, type: 'debit', transactionSubType: 'purchase' }],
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
      keyed([{ id: 'wrong-id', category: 'dining', confidence: 0.9, source: 'ai' }])
    );

    const result = await runCategorizationCore(
      [{ sourceType: SourceType.Bank, id: '1', description: 'AMAZON PURCHASE', amount: 1299, type: 'debit', transactionSubType: 'purchase' }],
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
      keyed([{ id: '1', transactionSubType: 'purchase', category: 'dining', confidence: 0.9, source: 'ai' }])
    );

    const result = await runCategorizationCore(
      [
        { sourceType: SourceType.Bank, id: '1', description: 'SWIGGY ORDER', amount: 350, type: 'debit', transactionSubType: 'purchase' },
        { sourceType: SourceType.Bank, id: '2', description: 'AMAZON PURCHASE', amount: 1299, type: 'debit', transactionSubType: 'purchase' },
        { sourceType: SourceType.Bank, id: '3', description: 'NETFLIX SUBSCRIPTION', amount: 649, type: 'debit', transactionSubType: 'purchase' },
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
      [{ sourceType: SourceType.Bank, id: '1', description: 'AMAZON PURCHASE', amount: 1299, type: 'debit', transactionSubType: 'purchase' }],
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
        [{ sourceType: SourceType.Bank, id: '1', description: 'AMAZON PURCHASE', amount: 1299, type: 'debit', transactionSubType: 'purchase' }],
        { generate },
      ),
    ).rejects.toBeInstanceOf(LLMError);
  });

  it('still falls back to keywords for a non-cancel LLM error', async () => {
    // Regression guard: only cancellations rethrow. Genuine LLM failures keep degrading to
    // keyword categorization so the user still gets a result.
    const generate = vi.fn().mockRejectedValue(new LLMError('malformed JSON', 'invalid-response'));

    const result = await runCategorizationCore(
      [{ sourceType: SourceType.Bank, id: '1', description: 'AMAZON PURCHASE', amount: 1299, type: 'debit', transactionSubType: 'purchase' }],
      { generate },
    );

    expect(result).toHaveLength(1);
    expect(result[0].source).toBe('keyword');
  });

  it('calls onProgress callback', async () => {
    const onProgress = vi.fn();
    const generate = vi.fn().mockResolvedValue('{}');

    await runCategorizationCore(
      [{ sourceType: SourceType.Bank, id: '1', description: 'X', amount: 100, type: 'debit', transactionSubType: 'purchase' }],
      { generate, onProgress },
    );

    expect(onProgress).toHaveBeenCalled();
  });
});

// ── Keyword-fallback observability (fix 1) ─────────────────────────────────────
// A row falling to the keyword fallback inside a SUCCEEDED batch was previously
// silent — the obs-4 CC-payment investigation couldn't see why the row degraded.
// The fallback must now log every occurrence.

describe('keyword fallback logging', () => {
  beforeEach(() => {
    vi.stubEnv('SENSITIVE_DEBUG_LOGGING', 'true');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('logs when a successful batch omits a row and the keyword fallback catches it', async () => {
    using log = vi.spyOn(console, 'log').mockImplementation(() => {});
    // The model answers only id 2; row 1 must fall to the fallback AND be logged.
    const generate = vi.fn().mockResolvedValue(
      keyed([{ id: '2', transactionSubType: 'purchase', category: 'dining', confidence: 0.9 }]),
    );

    const result = await runCategorizationCore(
      [
        { sourceType: SourceType.Bank, id: '1', description: 'AMAZON PURCHASE', amount: 1299, type: 'debit', transactionSubType: 'purchase' },
        { sourceType: SourceType.Bank, id: '2', description: 'SWIGGY ORDER', amount: 350, type: 'debit', transactionSubType: 'purchase' },
      ],
      { generate },
    );

    expect(result).toHaveLength(2);
    expect(result[0].source).toBe('keyword');
    expect(result[1].source).toBe('ai');

    expect(log).toHaveBeenCalledWith(
      '[lib/categorization/core.ts:runCategorizationCore]',
      'Categorizer',
      '[KEYWORD FALLBACK] batch succeeded but the model returned no valid entry for this row — keyword guess applied',
      { id: '1', keywordCategory: 'shopping', issue: 'omitted' },
    );
  });

  it('does not log a fallback for rows the model answered', async () => {
    using log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const generate = vi.fn().mockResolvedValue(
      keyed([{ id: '1', transactionSubType: 'purchase', category: 'dining', confidence: 0.9 }]),
    );

    await runCategorizationCore(
      [{ sourceType: SourceType.Bank, id: '1', description: 'SWIGGY ORDER', amount: 350, type: 'debit', transactionSubType: 'purchase' }],
      { generate },
    );

    const fallbackLogs = log.mock.calls.filter(
      call => call[0] === '[lib/categorization/core.ts:runCategorizationCore]' && String(call[2]).includes('KEYWORD FALLBACK'),
    );
    expect(fallbackLogs).toHaveLength(0);
  });
});
