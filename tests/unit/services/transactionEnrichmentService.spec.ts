import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
  enrichImportedTransactions,
  recategorizeStoredTransactions,
  mergeRecategorizedTransactions,
} from '@/lib/services/transactionEnrichmentService';
import { makeTransaction, makeCategory } from '@tests/unit/factories';
import { CategorizedBy, SourceType } from '@/types';
import { TransactionType } from '@/models/TransactionType';

// Mock fetch — the only external boundary (LLM HTTP calls go through here)
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

// ── Helpers ────────────────────────────────────────────────────────────────────

function categorizationResponse(results: Array<{ id: string; category: string; confidence: number }>) {
  const response = JSON.stringify(Object.fromEntries(results.map(({ id, ...classification }) => [id, {
    classificationStatus: 'resolved', transactionSubType: 'purchase', ...classification,
  }])));
  return Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve({
      response,
      prompt_eval_count: 10,
      eval_count: 20,
    }),
    text: () => Promise.resolve(JSON.stringify({ response })),
  });
}

// ── Setup ──────────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
});

// ── Tests ──────────────────────────────────────────────────────────────────────

describe('enrichImportedTransactions', () => {
  it.each([SourceType.Bank, SourceType.CreditCard])('preserves merchant through initial and background %s classification without brand substitutions', async (sourceType) => {
    const tx = makeTransaction({ description: 'APPLETON HOTEL REF:123456', merchant: 'APPLETON HOTEL',
      sourceType, transactionSubType: 'purchase' });
    for (const classify of [enrichImportedTransactions, recategorizeStoredTransactions]) {
      mockFetch.mockResolvedValue(categorizationResponse([{ id: tx.id, category: 'travel', confidence: 0.95 }]));
      const [classified] = await classify([tx], { provider: 'ollama', baseUrl: 'http://localhost', model: 'test' });
      expect(classified.merchant).toBe('APPLETON HOTEL');
      expect(classified.description).toBe(tx.description);
      expect(classified.amount).toBe(tx.amount);
      expect(classified.id).toBe(tx.id);
      const request = JSON.parse(mockFetch.mock.calls.at(-1)![1].body as string);
      expect(request.prompt).toContain('"merchant":"APPLETON HOTEL"');
    }
  });
  it('returns empty array for empty input', async () => {
    const result = await enrichImportedTransactions([], {
      provider: 'ollama', baseUrl: 'http://localhost', model: 'llama3',
    });

    expect(result).toEqual([]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('preserves identified merchant names and applies AI categorization', async () => {
    const tx = makeTransaction({ description: 'AMAZON RETAIL', merchant: 'Amazon Retail' });
    mockFetch.mockResolvedValue(categorizationResponse([
      { id: tx.id, category: 'shopping', confidence: 0.9 },
    ]));

    const result = await enrichImportedTransactions([tx], {
      provider: 'ollama', baseUrl: 'http://localhost:11434', model: 'llama3',
    });

    expect(result).toHaveLength(1);
    expect(result[0].merchant).toBe('Amazon Retail');
    // Category applied from LLM result
    expect(result[0].category.id).toBe('shopping');
    expect(result[0].categoryConfidence).toBe(0.9);
    expect(result[0].categorizedBy).toBe('ai');
  });
});

describe('recategorizeStoredTransactions', () => {
  it.each([SourceType.Bank, SourceType.CreditCard])('preserves %s source through both classification paths', async (sourceType) => {
    const original = makeTransaction({ id: 'source-preserved', description: 'Coffee Shop', sourceType, transactionSubType: 'purchase' });
    for (const classify of [enrichImportedTransactions, recategorizeStoredTransactions]) {
      mockFetch.mockResolvedValue(categorizationResponse([{ id: original.id, category: 'dining', confidence: 0.95 }]));
      const [classified] = await classify([original], { provider: 'ollama', baseUrl: 'http://localhost', model: 'test-model' });
      expect(classified.sourceType).toBe(sourceType);
      expect(classified.category.id).toBe('dining');
      expect(classified.id).toBe(original.id);
      expect(classified.amount).toBe(original.amount);
      expect(classified.type).toBe(original.type);
    }
  });

  it('returns empty array for empty input', async () => {
    const result = await recategorizeStoredTransactions([], {
      provider: 'ollama', baseUrl: 'http://localhost', model: 'llama3',
    });

    expect(result).toEqual([]);
  });

  it('preserves merchants and applies AI categorization', async () => {
    const tx = makeTransaction({ description: 'SWIGGY ORDER', merchant: 'Swiggy' });
    mockFetch.mockResolvedValue(categorizationResponse([
      { id: tx.id, category: 'dining', confidence: 0.85 },
    ]));

    const result = await recategorizeStoredTransactions([tx], {
      provider: 'ollama', baseUrl: 'http://localhost:11434', model: 'llama3',
    });

    expect(result).toHaveLength(1);
    expect(result[0].merchant).toBe('Swiggy');
    expect(result[0].category.id).toBe('dining');
    expect(result[0].categoryConfidence).toBe(0.85);
  });
});

describe('mergeRecategorizedTransactions', () => {
  it.each(['failed', 'omitted', 'truncated', 'invalid', 'oversized'] as const)(
    'keeps saved classification when an explicit retry returns %s fallback', (kind) => {
      const current = makeTransaction({ id: 'payment', type: 'credit', sourceType: SourceType.CreditCard,
        transactionSubType: 'debt', category: makeCategory('cc_bill_payment'),
        categorizedBy: CategorizedBy.AI, categoryConfidence: 0.95 });
      const fallback = current.cloneWith({ category: 'other', categorizedBy: CategorizedBy.Keyword,
        categoryConfidence: 0.3, reviewReasons: ['subtype_inferred'],
        classificationIssue: { kind, message: 'No valid response' } });
      expect(mergeRecategorizedTransactions([current], [fallback], [current.cloneWith({})]).transactions[0]).toBe(current);
    },
  );

  it('retains an explicit unresolved explanation without discarding the existing classification', () => {
    const current = makeTransaction({ transactionSubType: 'purchase', categorizedBy: CategorizedBy.AI });
    const classificationIssue = { kind: 'unresolved' as const, message: 'Purpose is ambiguous' };
    const returned = current.cloneWith({ reviewReasons: ['classification_unresolved'], classificationIssue });
    const [merged] = mergeRecategorizedTransactions([current], [returned], [current.cloneWith({})]).transactions;
    expect(merged.classificationIssue).toEqual(classificationIssue);
    expect(merged.reviewReasons).toContain('classification_unresolved');
    expect(merged.category.id).toBe(current.category.id);
    expect(merged.transactionSubType).toBe(current.transactionSubType);
  });

  it('clears an old failed-attempt explanation when explicit reclassification succeeds', () => {
    const current = makeTransaction({ transactionSubType: 'purchase', categorizedBy: CategorizedBy.AI }).cloneWith({
      classificationIssue: { kind: 'omitted', message: 'Earlier attempt omitted this row' } });
    const returned = current.cloneWith({ category: 'dining', categorizedBy: CategorizedBy.AI,
      classificationIssue: undefined });
    const [merged] = mergeRecategorizedTransactions([current], [returned], [current.cloneWith({})]).transactions;
    expect(merged.category.id).toBe('dining');
    expect(merged.classificationIssue).toBeUndefined();
  });

  it('07C copies classification fields rather than replacing the whole transaction', () => {
    const original = makeTransaction({ id: 't1', description: 'old' });
    const updated = makeTransaction({ id: 't1', description: 'new' });

    const result = mergeRecategorizedTransactions([original], [updated], [original.cloneWith({})]).transactions;

    expect(result).toHaveLength(1);
    expect(result[0].description).toBe('old');
  });

  it('preserves non-matching transactions', () => {
    const original1 = makeTransaction({ id: 't1', description: 'keep' });
    const original2 = makeTransaction({ id: 't2', description: 'keep2' });
    const updated = makeTransaction({ id: 't1', description: 'updated' });

    const result = mergeRecategorizedTransactions([original1, original2], [updated], [original1.cloneWith({})]).transactions;

    expect(result).toHaveLength(2);
    expect(result.find((t) => t.id === 't2')!.description).toBe('keep2');
  });

  it('returns original when no overlap', () => {
    const original = makeTransaction({ id: 't1' });
    const updated = makeTransaction({ id: 't2' });

    const result = mergeRecategorizedTransactions([original], [updated], [original.cloneWith({})]).transactions;

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('t1');
  });

  // ── Gap coverage ──────────────────────────────────────────────────────────────

  it('leaves merchant absent when it was not identified', async () => {
    const tx = makeTransaction({ description: 'AMAZON RETAIL' });
    // merchant is undefined by default from makeTransaction
    mockFetch.mockResolvedValue(categorizationResponse([
      { id: tx.id, category: 'shopping', confidence: 0.9 },
    ]));

    const result = await enrichImportedTransactions([tx], {
      provider: 'ollama', baseUrl: 'http://localhost:11434', model: 'llama3',
    });

    expect(result).toHaveLength(1);
    expect(result[0].merchant).toBeUndefined();
    expect(result[0].description).toBe('AMAZON RETAIL');
  });

  it('propagates error when model is missing', async () => {
    const tx = makeTransaction({ description: 'SOME PURCHASE' });

    await expect(
      enrichImportedTransactions([tx], {
        provider: 'ollama', baseUrl: 'http://localhost:11434',
      }),
    ).rejects.toThrow('AI categorization requires a model');
  });

  it('preserves transactions unchanged when categorization excludes them', async () => {
    // Transfer category is in the NON_CATEGORIZABLE set, so categorizeTransactions
    // returns empty results without generating merchant hints.
    const tx = makeTransaction({
      description: 'AMAZON RETAIL',
      category: makeCategory('transfer'),
      transactionSubType: 'self_transfer',
      categorizedBy: 'manual' as import('@/models/CategorizedBy').CategorizedBy,
    });

    const result = await enrichImportedTransactions([tx], {
      provider: 'ollama', baseUrl: 'http://localhost:11434', model: 'llama3',
    });

    expect(result).toHaveLength(1);
    expect(result[0].merchant).toBeUndefined();
    // Category stays as transfer (unchanged by AI)
    expect(result[0].category.id).toBe('transfer');
  });

  it('mergeRecategorizedTransactions handles multiple matching originals', () => {
    const original1 = makeTransaction({ id: 't1', description: 'old1' });
    const original2 = makeTransaction({ id: 't2', description: 'old2' });
    const original3 = makeTransaction({ id: 't3', description: 'old3' });
    const updated1 = makeTransaction({ id: 't1', description: 'new1' });
    const updated2 = makeTransaction({ id: 't2', description: 'new2' });

    const result = mergeRecategorizedTransactions(
      [original1, original2, original3],
      [updated1, updated2],
      [original1.cloneWith({}), original2.cloneWith({})],
    ).transactions;

    expect(result).toHaveLength(3);
    expect(result.find((t) => t.id === 't1')!.description).toBe('old1');
    expect(result.find((t) => t.id === 't2')!.description).toBe('old2');
    expect(result.find((t) => t.id === 't3')!.description).toBe('old3');
  });

  it('07C refuses responses without a requested baseline and leaves manual rows untouched', () => {
    const row = makeTransaction({ id: 'manual', transactionSubType: 'purchase', categorizedBy: CategorizedBy.Manual });
    const result = row.cloneWith({ category: 'dining', categorizedBy: CategorizedBy.AI });
    expect(mergeRecategorizedTransactions([row], [result], [row.cloneWith({})]).transactions[0]).toBe(row);
    const automatic = row.cloneWith({ categorizedBy: CategorizedBy.AI });
    expect(mergeRecategorizedTransactions([automatic], [result], []).transactions[0]).toBe(automatic);
    expect(mergeRecategorizedTransactions([], [result], [automatic]).transactions).toEqual([]);
  });

  it('07C snapshots are independent of later in-place classification or reason changes', () => {
    const row = makeTransaction({ id: 'changed', transactionSubType: 'purchase', categorizedBy: CategorizedBy.AI });
    const baseline = row.cloneWith({});
    const result = row.cloneWith({ category: 'dining' });
    expect(row.reviewReasons).not.toBe(baseline.reviewReasons);
    row.categoryConfidence = 0.5;
    expect(mergeRecategorizedTransactions([row], [result], [baseline]).transactions[0]).toBe(row);
    row.reviewReasons.push('classification_unresolved');
    expect(baseline.reviewReasons).toEqual([]);
    expect(mergeRecategorizedTransactions([row], [result], [baseline]).transactions[0]).toBe(row);
  });

  it('07C preserves all current non-classification fields while applying a returned subtype', () => {
    const baseline = makeTransaction({ id: 'fee', description: 'Account charge', transactionSubType: 'purchase', categorizedBy: CategorizedBy.AI });
    const current = baseline.cloneWith({
      isAnomaly: true, anomalyDismissed: true,
      verificationConfidence: 0.87, llmConfidence: 0.61, sourceFileHash: 'recorded-file',
    });
    const returned = baseline.cloneWith({
      description: 'Must not replace description', amount: 999, type: TransactionType.Credit,
      category: 'taxes', transactionSubType: 'charge', merchant: 'Account charge',
      categoryConfidence: 0.96, reviewReasons: ['low_confidence'],
    });
    const [merged] = mergeRecategorizedTransactions([current], [returned], [baseline]).transactions;
    expect(merged.toJSON()).toEqual({
      ...current.toJSON(), category: 'taxes', transactionSubType: 'charge',
      merchant: 'Account charge', categoryConfidence: 0.96, reviewReasons: ['low_confidence'],
    });
  });
});

it('separates skipped, failed, unresolved and confirmed outcomes without overwriting existing choices', () => {
  const rows = ['investment','omitted','unknown','good','deleted'].map(id =>
    makeTransaction({id, sourceType:SourceType.Bank, type:'debit', transactionSubType:'purchase', category:makeCategory('shopping'), categorizedBy:CategorizedBy.AI}));
  rows[0] = rows[0].cloneWith({transactionSubType:'investment',category:'investment',categorizedBy:CategorizedBy.Rule});
  const summary = mergeRecategorizedTransactions(rows.slice(0,4), [
    rows[0], rows[1].cloneWith({category:'other',categorizedBy:CategorizedBy.Keyword, classificationIssue:{kind:'omitted',message:'Missing'}}),
    rows[2].cloneWith({classificationIssue:{kind:'unresolved',message:'Unknown purpose'},reviewReasons:['classification_unresolved']}),
    rows[3].cloneWith({category:'dining'}), rows[4],
  ], rows);
  expect(summary).toMatchObject({categorized:1, needReview:1, skipped:2, failed:1});
  expect(summary.transactions[0]).toBe(rows[0]);
  expect(summary.transactions[1]).toBe(rows[1]);
  expect(summary.transactions[2].classificationIssue?.kind).toBe('unresolved');
  expect(summary.transactions[3].category.id).toBe('dining');
});
