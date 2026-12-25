import { describe, it, expect, vi } from 'vitest';
import { buildCategorizationSchema, validateCategorizationBatchResponse } from '@/lib/categorization/batchContract';
import { runCategorizationCore } from '@/lib/categorization/core';
import { applyCategorizationResults } from '@/lib/categorization/aiCategorizer';
import { TRANSACTION_SUB_TYPES, Transaction } from '@/models/Transaction';
import { SourceType } from '@/models/SourceType';
import { TransactionType } from '@/models/TransactionType';
import { categoriesFor } from '@/lib/classification/subtypeCategories';
import { reviewSessionRepository } from '@/lib/review/reviewSessionRepository';
import { makeTransaction } from '../factories';
import type { CategorizationTransactionInput } from '@/lib/categorization/types';

const batch: CategorizationTransactionInput[] = [
  { id: 'credit', description: 'Merchant credit', amount: 2, type: 'credit', sourceType: SourceType.CreditCard },
  { id: 'tax', description: 'IGST', amount: 36.45, type: 'debit', sourceType: SourceType.CreditCard },
];
const tax = { classificationStatus: 'resolved', transactionSubType: 'charge', category: 'taxes', confidence: 0.95 };

describe('batch-specific classification contract', () => {
  it.each([SourceType.Bank, SourceType.CreditCard])('derives every allowed pair for %s from the real authority', source => {
    for (const direction of [TransactionType.Credit, TransactionType.Debit]) {
      const schema = buildCategorizationSchema([{ ...batch[0], sourceType: source, type: direction }]);
      const branches = schema.properties?.credit.anyOf ?? [];
      const actual = branches.flatMap(branch => (branch.properties?.category?.enum ?? []).map(category =>
        [branch.properties?.transactionSubType?.enum?.[0], category]));
      const expected = TRANSACTION_SUB_TYPES.flatMap(subtype => categoriesFor(subtype, direction, source).map(category => [subtype, category.id]));
      expect(actual).toEqual(expected);
      expect(schema.required).toEqual(['credit']);
      expect(schema.additionalProperties).toBe(false);
      expect(branches.at(-1)?.required).toEqual(['classificationStatus', 'reason']);
    }
  });

  it('retains an unresolved reason and valid siblings without guessing a classification', () => {
    const parsed = validateCategorizationBatchResponse(JSON.stringify({
      credit: { classificationStatus: 'unresolved', reason: 'The merchant credit does not identify its purpose.' }, tax,
    }), batch);
    expect(parsed.issues.size).toBe(0);
    expect(parsed.results.get('credit')).toEqual({ id: 'credit', classificationStatus: 'unresolved', source: 'ai', reason: 'The merchant credit does not identify its purpose.' });
    expect(parsed.results.get('tax')).toMatchObject({ transactionSubType: 'charge', category: 'taxes' });
  });

  it.each([
    { classificationStatus: 'resolved', transactionSubType: 'purchase', category: 'shopping', confidence: 0.98 },
    { classificationStatus: 'resolved', transactionSubType: 'refund', category: 'income', confidence: 0.98 },
    { classificationStatus: 'resolved', transactionSubType: 'refund', category: 'shopping' },
    { classificationStatus: 'resolved', transactionSubType: 'refund', category: 'shopping', confidence: 1.2 },
    { classificationStatus: 'resolved', transactionSubType: 'refund', category: 'shopping', confidence: '0.9' },
    { classificationStatus: 'unresolved' },
    { classificationStatus: 'unresolved', reason: '   ' },
    { classificationStatus: 'unresolved', reason: 'x'.repeat(241) },
    { classificationStatus: 'unresolved', reason: 'Unknown', category: 'shopping' },
    { classificationStatus: 'unresolved', reason: 'Unknown', unexpected: 'value' },
  ])('rejects invalid credit response %j while retaining the tax sibling', entry => {
    const parsed = validateCategorizationBatchResponse(JSON.stringify({ credit: entry, tax }), batch);
    expect(parsed.results.has('credit')).toBe(false);
    expect(parsed.issues.get('credit')?.kind).toBe('invalid');
    expect(parsed.results.has('tax')).toBe(true);
  });

  it('distinguishes omission from an explicit unresolved decision and ignores foreign IDs', () => {
    const parsed = validateCategorizationBatchResponse(JSON.stringify({ tax, stranger: tax }), batch);
    expect(parsed.issues.get('credit')).toEqual({ kind: 'omitted', message: 'No classification returned for this transaction.' });
    expect([...parsed.results.keys()]).toEqual(['tax']);
  });

  it.each([
    '{"tax":{"classificationStatus":"resolved","transactionSubType":"charge","category":"taxes","confidence":0.9},"tax":{"classificationStatus":"resolved","transactionSubType":"purchase","category":"shopping","confidence":0.9}}',
  ])('does not silently take the last duplicate ID', text => {
    expect(validateCategorizationBatchResponse(text, batch).issues.get('tax')?.message).toContain('Multiple');
  });

  it.each([JSON.stringify([{id:'tax', ...tax}]), '[]', '```json\n{}\n```', 'null', '42', '{"tax":', ''])('reports malformed output without inventing a model explanation', text => {
    const parsed = validateCategorizationBatchResponse(text, batch);
    expect(parsed.results.size).toBe(0);
    expect([...parsed.issues.values()].every(issue => issue.kind === 'invalid')).toBe(true);
  });

  it('makes no retry for an omitted ID or forbidden combination', async () => {
    const generate = vi.fn().mockResolvedValue(JSON.stringify({
      credit: { classificationStatus: 'resolved', transactionSubType: 'purchase', category: 'shopping', confidence: 0.98 },
    }));
    const results = await runCategorizationCore(batch, { generate });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ source: 'keyword', classificationIssue: { kind: 'invalid' } });
    expect(results[1]).toMatchObject({ source: 'keyword', classificationIssue: { kind: 'omitted' } });
  });

  it('does not treat an output-limit response as completed classification even if its JSON parses', async () => {
    const generate = vi.fn().mockResolvedValue({ text: JSON.stringify({ tax }), finishReason: 'length' });
    const results = await runCategorizationCore(batch, { generate });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(results.every(result => result.classificationStatus !== 'unresolved' && result.classificationIssue?.kind === 'truncated')).toBe(true);
  });

  it('preserves the model reason through application, JSON and the real review repository', () => {
    sessionStorage.clear();
    const transaction = makeTransaction({ id: 'credit', type: 'credit', sourceType: SourceType.CreditCard });
    const [updated] = applyCategorizationResults([transaction], [{ id: 'credit', classificationStatus: 'unresolved', reason: 'Purpose unknown', source: 'ai' }]);
    const restored = Transaction.fromJSON(JSON.parse(JSON.stringify(updated.toJSON())));
    expect(restored.classificationIssue).toEqual({ kind: 'unresolved', message: 'Purpose unknown' });
    reviewSessionRepository.save({ transactions: [restored], originalCategoryIds: { credit: 'other' }, currency: restored.localCurrency,
      format: 'pdf', statementType: 'credit_card', fileName: 'test', parseDate: new Date(), warnings: [] });
    expect(reviewSessionRepository.load()?.transactions[0].classificationIssue).toEqual(restored.classificationIssue);
  });

  it('clears stale diagnostics after a valid new classification', () => {
    const transaction = makeTransaction({ id: 'tax', sourceType: SourceType.CreditCard }).cloneWith({
      classificationIssue: { kind: 'omitted', message: 'No classification returned for this transaction.' }, reviewReasons: ['subtype_inferred'],
    });
    const [updated] = applyCategorizationResults([transaction], [{ id: 'tax', transactionSubType: 'charge', category: 'taxes', confidence: 0.9, source: 'ai' }]);
    expect(updated.classificationIssue).toBeUndefined();
    expect(updated.reviewReasons).not.toContain('subtype_inferred');
  });
});

it.each([
  { ...tax, id: 'tax' }, { ...tax, id: 'credit' },
  ...['unrecognized', 'bank_transfer', 'imps_transfer', 'constructor', '__proto__'].map(category => ({
    ...tax, transactionSubType: 'purchase', category,
  })),
  ...[-0.01, 1.01, null, 'high', '0.85'].map(confidence => ({ ...tax, confidence })),
])('rejects conflicting identifiers and invalid labels or scores %j', entry => {
  const result = validateCategorizationBatchResponse(JSON.stringify({ tax: entry }), batch);
  expect(result.issues.get('tax')?.kind).toBe('invalid');
  expect(result.results.size).toBe(0);
});

it.each(['category', 'confidence', 'classificationStatus', 'transactionSubType', 'categ\\u006fry'])(
  'rejects a duplicate %s even if the final value is valid', field => {
    const text = JSON.stringify({ tax, credit: { classificationStatus:'unresolved', reason:'Contains { brackets } and "quotes"' } })
      .replace('"tax":{', '"tax":{"' + field + '":null,');
    const result = validateCategorizationBatchResponse(text, batch);
    expect(result.issues.get('tax')?.kind).toBe('invalid');
    expect([...result.results.keys()]).toEqual(['credit']);
  });

it('repacks the remaining rows when the observed cost rises after a valid response', async () => {
  let capacity = 3;
  const sent: string[][] = [];
  const rows = Array.from({length: 7}, (_, i) => ({ ...batch[1], id: String(i) }));
  const results = await runCategorizationCore(rows, {
    fitsBatch: items => items.length <= capacity,
    onValidatedResponse: () => { capacity = 1; },
    generate: async (_, items) => {
      sent.push(items.map(item => item.id));
      return { finishReason:'stop', text:JSON.stringify(Object.fromEntries(items.map(item => [item.id, tax]))) };
    },
  });
  expect(sent).toEqual([['0','1','2'],['3'],['4'],['5'],['6']]);
  expect(results.map(r => r.id)).toEqual(rows.map(r => r.id));
  expect(results.every(r => r.source === 'ai')).toBe(true);
});

it.each([
  ['investment', 'dividend', 'investment', 'dividends'],
  ['payment', 'cc_payment', 'debt', 'cc_bill_payment'],
  ['debt_payment', 'credit_card_payment', 'debt', 'cc_bill_payment'],
  ['income', 'salary', 'income', 'income'],
])('checks the normalized pair %s and %s against the actual account', (subtype, alias, expected, category) => {
  const row = { ...batch[0], sourceType: expected === 'debt' ? SourceType.CreditCard : SourceType.Bank };
  const text = JSON.stringify({ credit: { ...tax, transactionSubType: subtype, category: alias } });
  expect(validateCategorizationBatchResponse(text, [row]).results.get('credit')).toMatchObject({
    category, transactionSubType: expected, source: 'ai',
  });
  expect(validateCategorizationBatchResponse(text, [{ ...row, type: 'debit' }]).issues.get('credit')?.kind).toBe('invalid');
});

it('accepts an explicit Other purchase and both confidence boundaries', () => {
  for (const confidence of [0, 1]) {
    const text = JSON.stringify({ tax: { ...tax, transactionSubType: 'purchase', category: 'other', confidence } });
    expect(validateCategorizationBatchResponse(text, batch).results.get('tax')).toMatchObject({
      category: 'other', transactionSubType: 'purchase', confidence, source: 'ai',
    });
  }
});
