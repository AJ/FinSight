import { batchTransactions, categorizeByKeywords } from '@/lib/categorization/core';
import { setTestContext, withModelDiscovery } from '../helpers/modelTransport';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { applyCategorizationResults, categorizeTransactions, deriveBatchSize } from '@/lib/categorization/aiCategorizer';
import { CategorizedBy, SourceType } from '@/types';
import { makeTransaction, makeCategory } from '@tests/unit/factories';
import { useMerchantRuleStore } from '@/lib/store/merchantRuleStore';
import '@/lib/categorization/categories';

function keyed(rows: Array<{ id: string; category: string; confidence: number; transactionSubType?: string; source?: string }>) {
  return JSON.stringify(Object.fromEntries(rows.map(({ id, category, confidence, transactionSubType }) =>
    [id, { classificationStatus: 'resolved', transactionSubType: transactionSubType ?? 'purchase', category, confidence }])));
}

const mockFetch = vi.fn();
vi.stubGlobal('fetch', withModelDiscovery(mockFetch));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useMerchantRuleStore.setState({ rules: [] });
  setTestContext({
    contextLength: undefined,
    source: 'settings_cache',
    provider: 'ollama',
    modelId: 'llama3',
  });
});

describe('categorizeByKeywords', () => {
  it('returns shopping for Amazon descriptions', () => {
    const result = categorizeByKeywords({ description: 'AMAZON PURCHASE', amount: 1299, type: 'debit', transactionSubType: 'purchase', sourceType: SourceType.Bank });
    expect(result).toBe('shopping');
  });

  it('returns other for unknown merchant', () => {
    const result = categorizeByKeywords({ description: 'XYZ UNKNOWN MERCHANT', amount: 500, type: 'debit', transactionSubType: 'purchase', sourceType: SourceType.Bank });
    expect(result).toBe('other');
  });
});

describe('applyCategorizationResults', () => {
  it('preserves existing metadata', () => {
    const original = makeTransaction({ id: '1' });
    const results = [{ id: '1', category: 'dining', confidence: 0.9, source: 'ai' as const }];
    const updated = applyCategorizationResults([original], results);
    expect(updated[0].description).toBe('Test Transaction');
    expect(updated[0].amount).toBe(100);
  });

  it('skips transactions not in results', () => {
    const txns = [makeTransaction({ id: '1' }), makeTransaction({ id: '2' })];
    const results = [{ id: '1', category: 'dining', confidence: 0.9, source: 'ai' as const }];
    const updated = applyCategorizationResults(txns, results);
    expect(updated[1].category.id).toBe('shopping'); // Unchanged
  });

  it('keeps original category for unknown category ID', () => {
    const txns = [makeTransaction({ id: '1' })];
    const results = [{ id: '1', category: 'nonexistent_category', confidence: 0.9, source: 'ai' as const }];
    const updated = applyCategorizationResults(txns, results);
    // Category.fromId returns null for unknown IDs → falls back to original
    expect(updated[0].category.id).toBe('shopping');
  });

  it('sets categoryConfidence from result', () => {
    const txns = [makeTransaction({ id: '1' })];
    const results = [{ id: '1', category: 'dining', confidence: 0.85, source: 'ai' as const }];
    const updated = applyCategorizationResults(txns, results);
    expect(updated[0].categoryConfidence).toBe(0.85);
  });

  it('sets categorizedBy based on source', () => {
    const txns = [makeTransaction({ id: '1' })];
    const results = [{ id: '1', category: 'dining', confidence: 0.9, source: 'ai' as const }];
    const updated = applyCategorizationResults(txns, results);
    expect(updated[0].categorizedBy).toBe(CategorizedBy.AI);
  });

  it('does NOT stamp low_confidence regardless of category confidence (verification stamper owns it)', () => {
    // low_confidence was relocated from the categorizer to the verification stamper
    // (spec §6.3). The categorizer sets categoryConfidence but never derives
    // low_confidence from it — covering both low (0.5) and high (1.0) bounds.
    const low = applyCategorizationResults(
      [makeTransaction({ id: '1' })],
      [{ id: '1', transactionSubType: 'purchase', category: 'dining', confidence: 0.5, source: 'ai' as const }],
    );
    expect(low[0].reviewReasons).toEqual([]);
    expect(low[0].categoryConfidence).toBe(0.5);

    const high = applyCategorizationResults(
      [makeTransaction({ id: '1' })],
      [{ id: '1', transactionSubType: 'purchase', category: 'dining', confidence: 1.0, source: 'rule' as const }],
    );
    expect(high[0].reviewReasons).toEqual([]);
  });

  it('maps source "rule" to CategorizedBy.Rule', () => {
    const txns = [makeTransaction({ id: '1' })];
    const results = [{ id: '1', category: 'shopping', confidence: 0.98, source: 'rule' as const }];
    const updated = applyCategorizationResults(txns, results);
    expect(updated[0].categorizedBy).toBe(CategorizedBy.Rule);
  });

  it('maps source "keyword" to CategorizedBy.Keyword', () => {
    const txns = [makeTransaction({ id: '1' })];
    const results = [{ id: '1', category: 'shopping', confidence: 0.3, source: 'keyword' as const }];
    const updated = applyCategorizationResults(txns, results);
    expect(updated[0].categorizedBy).toBe(CategorizedBy.Keyword);
  });
});

describe('batchTransactions', () => {
  it('splits transactions into batches', () => {
    const txns = Array.from({ length: 30 }, (_, i) =>
      makeTransaction({ id: String(i), description: `Transaction ${i}` })
    );
    const batches = batchTransactions(txns, 10);
    expect(batches).toHaveLength(3);
    expect(batches[0]).toHaveLength(10);
  });

  it('handles transactions fewer than batch size', () => {
    const txns = [makeTransaction({ id: '1' }), makeTransaction({ id: '2' })];
    const batches = batchTransactions(txns, 10);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(2);
  });

  it('handles empty input', () => {
    expect(batchTransactions([], 10)).toHaveLength(0);
  });

  it('handles exact batch size', () => {
    const txns = Array.from({ length: 10 }, (_, i) => makeTransaction({ id: String(i) }));
    const batches = batchTransactions(txns, 10);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(10);
  });
});

describe('categorizeTransactions', () => {
  function ollamaResponse(response: string) {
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

  it('returns empty for no transactions', async () => {
    const results = await categorizeTransactions([], {
      provider: 'ollama',
      baseUrl: 'http://localhost:11434',
      model: 'llama3',
    });
    expect(results).toEqual([]);
  });

  it('throws when model is missing', async () => {
    const txns = [makeTransaction({ id: '1' })];
    await expect(categorizeTransactions(txns, {
      provider: 'ollama',
      baseUrl: 'http://localhost:11434',
      model: '',
    })).rejects.toThrow('model');
  });

  it('throws when model is whitespace only', async () => {
    const txns = [makeTransaction({ id: '1' })];
    await expect(categorizeTransactions(txns, {
      provider: 'ollama',
      baseUrl: 'http://localhost:11434',
      model: '   ',
    })).rejects.toThrow('model');
  });

  it('uses LLM for transactions without merchant rules', async () => {
    mockFetch.mockResolvedValue(ollamaResponse(keyed([{
      id: '1',
      category: 'groceries',
      confidence: 0.9,
      source: 'ai',
    }])));

    const txns = [makeTransaction({ id: '1', description: 'MYSTORE GROCERY' })];
    const results = await categorizeTransactions(txns, {
      provider: 'ollama',
      baseUrl: 'http://localhost:11434',
      model: 'llama3',
    });

    expect(results).toEqual([expect.objectContaining({id:'1',source:'ai',category:'groceries',transactionSubType:'purchase'})]);
    expect(mockFetch).toHaveBeenCalled();
  });

  it('forwards the caller abort signal to the LLM fetch and propagates cancellation', async () => {
    // Cancel during the actual request and reject with the forwarded signal's reason.
    // Cancellation must propagate instead of becoming a keyword fallback.
    const controller = new AbortController();
    const reason = new Error('stop classification');
    let receivedSignal: AbortSignal | null | undefined;
    mockFetch.mockImplementation((_url, options: RequestInit) => {
      receivedSignal = options.signal;
      controller.abort(reason);
      return Promise.reject(receivedSignal?.reason);
    });

    const txns = [makeTransaction({ id: '1', description: 'MYSTORE GROCERY' })];
    await expect(categorizeTransactions(txns, {
      provider: 'ollama',
      baseUrl: 'http://localhost:11434',
      model: 'llama3',
      signal: controller.signal,
    })).rejects.toMatchObject({ name: 'LLMError', kind: 'cancelled', cause: reason });

    // The forwarded signal reached fetch and was aborted because the caller's signal was.
    expect(receivedSignal?.aborted).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('propagates pre-existing cancellation without dispatching a classification request', async () => {
    const controller = new AbortController();
    controller.abort('stop before classification');
    await expect(categorizeTransactions([makeTransaction({ id: '1', description: 'MYSTORE GROCERY' })], {
      provider: 'ollama', baseUrl: 'http://localhost:11434', model: 'llama3', signal: controller.signal,
    })).rejects.toMatchObject({ kind: 'cancelled' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('returns empty when all transactions have transfer/investment category', async () => {
    const txns = [
      makeTransaction({ id: '1', category: makeCategory('transfer', false), transactionSubType: 'self_transfer', categorizedBy: CategorizedBy.Manual }),
      makeTransaction({ id: '2', category: makeCategory('investment', false), transactionSubType: 'investment', categorizedBy: CategorizedBy.Rule }),
    ];

    const results = await categorizeTransactions(txns, {
      provider: 'ollama',
      baseUrl: 'http://localhost:11434',
      model: 'llama3',
    });

    expect(results).toEqual([]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('overrides the LLM category when a merchant rule matches (applied AFTER classification)', async () => {
    // Merchant rules no longer pre-empt the LLM. The LLM always runs and decides subtype+
    // category; a matching rule then overrides the category so user intent wins. The LLM's
    // subtype is kept.
    useMerchantRuleStore.setState({
      rules: [{
        merchantKey: 'AMAZON',
        direction: 'any',
        sourceType: 'any',
        categoryVotes: { shopping: 5 },
        activeCategoryId: 'shopping',
        status: 'confident',
        lastConfirmedCategoryId: 'shopping',
        lastConfirmedAt: '2024-01-15T10:00:00.000Z',
        sampleDescription: 'AMAZON PURCHASE',
        totalConfirmations: 5,
        runnerUpCategoryId: undefined,
        statusReason: 'single-category',
      }],
    });

    mockFetch.mockResolvedValue(ollamaResponse(keyed([{
      id: '1',
      category: 'other',
      transactionSubType: 'purchase',
      confidence: 0.4,
    }])));

    const txns = [makeTransaction({ id: '1', description: 'AMAZON PURCHASE', merchant: 'Amazon' })];
    const results = await categorizeTransactions(txns, {
      provider: 'ollama',
      baseUrl: 'http://localhost:11434',
      model: 'llama3',
    });

    expect(results).toHaveLength(1);
    expect(results[0].category).toBe('shopping');
    expect(results[0].source).toBe('rule');
    expect(results[0].confidence).toBe(0.98);
    expect(results[0].transactionSubType).toBe('purchase'); // LLM subtype kept
    expect(mockFetch).toHaveBeenCalled(); // LLM ran — no pre-emption
  });

  it('requires review instead of applying a source-incompatible merchant category', async () => {
    useMerchantRuleStore.setState({ rules: [{
      merchantKey: 'AMAZON', direction: 'any', sourceType: 'any',
      categoryVotes: { cc_bill_payment: 5 }, activeCategoryId: 'cc_bill_payment', status: 'confident',
      lastConfirmedCategoryId: 'cc_bill_payment', lastConfirmedAt: '2024-01-15T10:00:00.000Z',
      sampleDescription: 'AMAZON PURCHASE', totalConfirmations: 5, runnerUpCategoryId: undefined,
      statusReason: 'single-category',
    }] });
    mockFetch.mockResolvedValue(ollamaResponse(keyed([
      { id: 'override', transactionSubType: 'debt', category: 'loans', confidence: 0.9 },
    ])));
    const txn = makeTransaction({ id: 'override', description: 'AMAZON PURCHASE', merchant: 'Amazon', sourceType: SourceType.CreditCard });
    const results = await categorizeTransactions([txn], { provider: 'ollama', baseUrl: 'http://localhost:11434', model: 'llama3' });
    expect(results[0]).toMatchObject({ classificationStatus: 'unresolved' });
    expect(results[0].category).toBeUndefined();
    const updated = applyCategorizationResults([txn], results)[0];
    expect(updated.reviewReasons).toContain('classification_unresolved');
    expect(updated.type).toBe(txn.type);
    expect(updated.amount).toBe(txn.amount);
    expect(updated.sourceType).toBe(txn.sourceType);
    expect(updated.category.id).toBe(txn.category.id);
    expect(updated.classificationIssue?.kind).toBe('category-conflict');
    expect(updated.classificationIssue?.message).toContain('CC Bill Payment');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it.each([SourceType.Bank, SourceType.CreditCard])('does not manufacture Charge / Other from a merchant rule on %s', async sourceType => {
    useMerchantRuleStore.setState({ rules: [{
      merchantKey: 'EXAMPLE MERCHANT', direction: 'debit', sourceType,
      categoryVotes: { other: 5 }, activeCategoryId: 'other', status: 'confident',
      lastConfirmedCategoryId: 'other', lastConfirmedAt: '2024-01-15T10:00:00.000Z',
      sampleDescription: 'EXAMPLE MERCHANT', totalConfirmations: 5, runnerUpCategoryId: undefined,
      statusReason: 'single-category',
    }] });
    const txn = makeTransaction({ id: 'conflict', description: 'EXAMPLE MERCHANT', merchant: 'Example Merchant', sourceType });
    mockFetch.mockResolvedValue(ollamaResponse(JSON.stringify({ conflict: {
      classificationStatus: 'resolved', transactionSubType: 'charge', category: 'fees', confidence: 0.95,
    } })));
    const results = await categorizeTransactions([txn], { provider: 'ollama', baseUrl: 'http://localhost', model: 'test' });
    expect(results[0]).toMatchObject({ id: txn.id, classificationStatus: 'unresolved' });
    expect(results[0].category).toBeUndefined();
    expect(results[0].transactionSubType).toBeUndefined();
    const updated = applyCategorizationResults([txn], results)[0];
    expect(updated.reviewReasons).toContain('classification_unresolved');
    expect(updated.classificationIssue).toMatchObject({ kind: 'category-conflict' });
    expect(updated.classificationIssue?.message).toContain('Charge');
    expect(updated.category.id).toBe(txn.category.id);
    expect(updated.transactionSubType).toBe(txn.transactionSubType);
    expect(updated.amount).toBe(txn.amount);
    expect(updated.type).toBe(txn.type);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('still invokes the LLM and reports progress when a rule matches (no pre-emption)', async () => {
    useMerchantRuleStore.setState({
      rules: [{
        merchantKey: 'AMAZON',
        direction: 'any',
        sourceType: 'any',
        categoryVotes: { shopping: 5 },
        activeCategoryId: 'shopping',
        status: 'confident',
        lastConfirmedCategoryId: 'shopping',
        lastConfirmedAt: '2024-01-15T10:00:00.000Z',
        sampleDescription: 'AMAZON PURCHASE',
        totalConfirmations: 5,
        runnerUpCategoryId: undefined,
        statusReason: 'single-category',
      }],
    });

    mockFetch.mockResolvedValue(ollamaResponse(keyed([{
      id: '1',
      category: 'other',
      transactionSubType: 'purchase',
      confidence: 0.4,
    }])));

    const txns = [makeTransaction({ id: '1', description: 'AMAZON PURCHASE', merchant: 'Amazon' })];
    const onProgress = vi.fn();
    const results = await categorizeTransactions(txns, {
      provider: 'ollama',
      baseUrl: 'http://localhost:11434',
      model: 'llama3',
      onProgress,
    });

    expect(results).toHaveLength(1);
    expect(results[0].source).toBe('rule');
    expect(mockFetch).toHaveBeenCalled(); // LLM ran
    expect(onProgress).toHaveBeenCalledWith({
      total: 1,
      processed: 1,
      current: 0,
    });
  });

  it('invokes onProgress callback with correct progress numbers', async () => {
    const onProgress = vi.fn();

    mockFetch.mockResolvedValue(ollamaResponse(keyed([{
      id: '1',
      category: 'groceries',
      confidence: 0.9,
      source: 'ai',
    }])));

    const txns = [makeTransaction({ id: '1', description: 'WHOLEFOODS MARKET' })];
    await categorizeTransactions(txns, {
      provider: 'ollama',
      baseUrl: 'http://localhost:11434',
      model: 'llama3',
      onProgress,
    });

    expect(onProgress).toHaveBeenCalled();
    // Final call should show all processed
    const lastCall = onProgress.mock.calls[onProgress.mock.calls.length - 1][0];
    expect(lastCall.total).toBe(1);
    expect(lastCall.processed).toBe(1);
  });

  it('excludes skip-category transactions from mixed batch', async () => {
    mockFetch.mockResolvedValue(ollamaResponse(keyed([{
      id: '2',
      transactionSubType: 'purchase',
      category: 'groceries',
      confidence: 0.9,
      source: 'ai',
    }])));

    const txns = [
      makeTransaction({ id: '1', category: makeCategory('transfer', false), transactionSubType: 'self_transfer', categorizedBy: CategorizedBy.Manual }),
      makeTransaction({ id: '2', description: 'WHOLEFOODS MARKET' }),
    ];
    const results = await categorizeTransactions(txns, {
      provider: 'ollama',
      baseUrl: 'http://localhost:11434',
      model: 'llama3',
    });

    // Only the normal transaction appears; transfer is filtered by shouldSkipAICategorization
    expect(results).toHaveLength(1);
    expect(results[0].id).toBe('2');
    expect(results[0].source).toBe('ai');
  });

  it('does not promote a model-omitted row to a confirmed merchant-rule classification', async () => {
    // Seed a rule for "AMAZON"
    useMerchantRuleStore.setState({
      rules: [{
        merchantKey: 'AMAZON',
        direction: 'any',
        sourceType: 'any',
        categoryVotes: { shopping: 5 },
        activeCategoryId: 'shopping',
        status: 'confident',
        lastConfirmedCategoryId: 'shopping',
        lastConfirmedAt: '2024-01-15T10:00:00.000Z',
        sampleDescription: 'AMAZON PURCHASE',
        totalConfirmations: 5,
        runnerUpCategoryId: undefined,
        statusReason: 'single-category',
      }],
    });

    mockFetch.mockResolvedValue(ollamaResponse(keyed([{
      id: '2',
      transactionSubType: 'purchase',
      category: 'groceries',
      confidence: 0.9,
      source: 'ai',
    }])));

    const txns = [
      makeTransaction({ id: '1', description: 'AMAZON PURCHASE', merchant: 'Amazon' }),
      makeTransaction({ id: '2', description: 'WHOLEFOODS MARKET' }),
    ];
    const results = await categorizeTransactions(txns, {
      provider: 'ollama',
      baseUrl: 'http://localhost:11434',
      model: 'llama3',
    });

    expect(results).toHaveLength(2);
    const ruleResult = results.find(r => r.id === '1');
    const aiResult = results.find(r => r.id === '2');
    expect(ruleResult?.source).toBe('keyword');
    expect(ruleResult?.confidence).toBe(0.3);
    const updated = applyCategorizationResults(txns, results).find(t => t.id === '1')!;
    expect(updated.reviewReasons).toContain('subtype_inferred');
    expect(aiResult?.source).toBe('ai');
  });

  it('forwards statementType to the fetch call body', async () => {
    mockFetch.mockResolvedValue(ollamaResponse(keyed([{
      id: '1',
      category: 'dining',
      confidence: 0.9,
      source: 'ai',
    }])));

    const txns = [makeTransaction({ id: '1', description: 'RESTAURANT BILL' })];
    await categorizeTransactions(txns, {
      provider: 'ollama',
      baseUrl: 'http://localhost:11434',
      model: 'llama3',
      statementType: 'credit_card',
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const fetchBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    // statementType "credit_card" is rendered as "Credit Card" in the prompt
    expect(fetchBody.prompt).toContain('Credit Card');
  });

  it('identifies categorization in a real client empty-response failure and uses keyword fallback', async () => {
    const errors = vi.spyOn(console, 'error');
    try {
      mockFetch.mockResolvedValue(ollamaResponse(''));
      const results = await categorizeTransactions([makeTransaction({ id: '1', description: 'WHOLEFOODS MARKET' })], {
        provider: 'ollama', baseUrl: 'http://localhost:11434', model: 'llama3',
      });
      expect(results[0].source).toBe('keyword');
      const messages = errors.mock.calls.flatMap(args => args.map(value => value instanceof Error ? value.message : String(value))).join(' ');
      expect(messages).toContain('[categorize]');
      expect(messages).not.toContain('[unknown]');
    } finally { errors.mockRestore(); }
  });

  it('sends the requested model to the configured server', async () => {
    mockFetch.mockResolvedValue(ollamaResponse(keyed([{id:'1',category:'groceries',confidence:0.9}])));
    await categorizeTransactions([makeTransaction({id:'1'})], {
      provider:'ollama', baseUrl:'http://localhost:11434', model:'llama3',
    });
    expect(mockFetch.mock.calls[0][0]).toBe('http://localhost:11434/api/generate');
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).model).toBe('llama3');
  });

  it('uses derived batch size when context length is available', async () => {
    setTestContext({
      contextLength: 16384,
      source: 'settings_cache',
      provider: 'ollama',
      modelId: 'llama3',
    });

    // Create enough transactions to need batching
    const txns = Array.from({ length: 60 }, (_, i) =>
      makeTransaction({ id: String(i), description: `STORE ${i}` })
    );

    // Each batch call returns results for that batch
    mockFetch.mockImplementation((url: string, opts: RequestInit) => {
      const body = JSON.parse(opts.body as string);
      // Extract transaction IDs from the prompt to return matching results
      const ids = [...body.prompt.matchAll(/"id":\s*"(\d+)"/g)].map(m => m[1]);
      const results = ids.map(id => ({
        id,
        category: 'shopping',
        confidence: 0.9,
        source: 'ai',
      }));
      return ollamaResponse(keyed(results));
    });

    const classified = await categorizeTransactions(txns, {
      provider: 'ollama',
      baseUrl: 'http://localhost:11434',
      model: 'llama3',
    });
    expect(classified.map(row => row.id)).toEqual(txns.map(row => row.id));
    expect(classified.every(row => row.source === 'ai')).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('packs verbose credit-card descriptions against the actual prompt budget', async () => {
    setTestContext({
      contextLength: 8192,
      source: 'settings_cache',
      provider: 'ollama',
      modelId: 'llama3',
    });
    const txns = Array.from({ length: 25 }, (_, i) =>
      makeTransaction({ id: String(i), description: `CARD MERCHANT ${i} ${'very-long-narration '.repeat(35)}` })
    );
    mockFetch.mockImplementation((_url: string, opts: RequestInit) => {
      const prompt = JSON.parse(opts.body as string).prompt as string;
      const ids = [...prompt.matchAll(/"id":\s*"(\d+)"/g)].map(match => match[1]);
      return ollamaResponse(keyed(ids.map(id => ({
        id, category: 'shopping', confidence: 0.9, source: 'ai', transactionSubType: 'purchase',
      }))));
    });

    const results = await categorizeTransactions(txns, {
      provider: 'ollama', baseUrl: 'http://localhost:11434', model: 'llama3', statementType: 'credit_card',
    });

    // Fixed count batching would put all 25 long descriptions in one request.
    // Prompt-aware packing must split before dispatching an over-budget prompt.
    expect(mockFetch.mock.calls.length).toBeGreaterThan(1);
    expect(results).toHaveLength(25);
    expect(results.every(result => result.source === 'ai')).toBe(true);
  });

  it('passes a context-aware maxTokens to the generate call when context window is known', async () => {
    setTestContext({
      contextLength: 8192,
      source: 'settings_cache',
      provider: 'ollama',
      modelId: 'llama3',
    });
    mockFetch.mockResolvedValue(ollamaResponse(keyed([{
      id: '1', category: 'groceries', confidence: 0.9, source: 'ai',
    }])));

    const txns = [makeTransaction({ id: '1', description: 'WHOLEFOODS MARKET' })];
    await categorizeTransactions(txns, {
      provider: 'ollama',
      baseUrl: 'http://localhost:11434',
      model: 'llama3',
    });

    // Ollama maps maxTokens → options.num_predict. calculateMaxOutputTokens(8192, prompt)
    // must produce a positive number strictly less than 8192.
    const fetchBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(fetchBody.options.num_predict).toBeDefined();
    expect(fetchBody.options.num_predict).toBeGreaterThan(0);
    expect(fetchBody.options.num_predict).toBeLessThan(8192);
  });

  it('falls back to keyword categorization when the prompt overflows the context window', async () => {
    // Tiny context window → calculateMaxOutputTokens returns 0 → generate closure throws →
    // runCategorizationCore catches per-batch and falls back to keywords.
    setTestContext({
      contextLength: 500, // far too small for the categorization system prompt
      source: 'settings_cache',
      provider: 'ollama',
      modelId: 'llama3',
    });

    const txns = [makeTransaction({ id: '1', description: 'WHOLEFOODS MARKET' })];
    const results = await categorizeTransactions(txns, {
      provider: 'ollama',
      baseUrl: 'http://localhost:11434',
      model: 'llama3',
    });

    // No LLM call should have been made (the generate closure threw before fetch).
    expect(mockFetch).not.toHaveBeenCalled();
    // The transaction is still categorized — via keyword fallback.
    expect(results).toHaveLength(1);
    expect(results[0].source).toBe('keyword');
    expect(results[0].confidence).toBe(0.3);
  });
});

describe('deriveBatchSize', () => {
  // deriveBatchSize estimates the complete resolved result shape for its output reserve.
  // Linear-coupled regime (spec §6). CATEGORIZATION_SYSTEM_PROMPT is large (persona + category
  // taxonomy + rules), so windows too small to fit it yield a degenerate batch of 1; once the
  // window fits the overhead, batches grow with the window up to the 50-item cap.

  it('returns 1 (degenerate) when the window cannot fit the categorization system prompt', () => {
    expect(deriveBatchSize(256)).toBe(1);
  });

  it('clamps to MAX_BATCH_SIZE (50) for large windows', () => {
    expect(deriveBatchSize(8192)).toBeLessThanOrEqual(50);
    // The complete unresolved-result shape and 15% allowance admit 49 at 16K.
    expect(deriveBatchSize(16384)).toBe(49);
    expect(deriveBatchSize(128000)).toBe(50);
  });

  it('stays within [1, 50] across realistic windows', () => {
    for (const ctx of [512, 1024, 2048, 4096, 8192]) {
      const b = deriveBatchSize(ctx);
      expect(b).toBeGreaterThanOrEqual(1);
      expect(b).toBeLessThanOrEqual(50);
    }
  });

  it('grows with the window where the overhead fits (non-decreasing)', () => {
    const vals = [2048, 4096, 8192].map(size => deriveBatchSize(size));
    expect(vals[0]).toBeLessThanOrEqual(vals[1]);
    expect(vals[1]).toBeLessThanOrEqual(vals[2]);
  });
});
