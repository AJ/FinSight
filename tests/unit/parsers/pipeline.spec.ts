import { setTestContext, withModelDiscovery } from '../helpers/modelTransport';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { processStatement } from '@/lib/parsers/pipeline';
import { ManualTypeSelectionError } from '@/lib/parsers/typeDetection';
import type { LLMRuntimeConfig } from '@/lib/llm/types';
import { formatCreditCardTransactionInput } from '@/lib/parsers/lineNumbering';
import { aggregateByCard } from '@/components/creditCard/spendingAggregation';
import { reviewSessionRepository } from '@/lib/review/reviewSessionRepository';
import { finalizeReviewImport } from '@/lib/pipelines/postReviewPipeline';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { CategorizedBy } from '@/types';
import { applyCategorizationResults } from '@/lib/categorization/aiCategorizer';
import { attachVerificationToExtractionBundle } from '@/lib/services/statementVerificationService';
import { applyVerificationReviewReasons } from '@/lib/review/reviewReasons';
import { recheckReviewTotals } from '@/lib/review/recheckReviewTotals';
import { verificationChecks } from '@/lib/verification/verificationStatus';
import { extractionStage } from '../../mocks/llmProtocol';

// Mock fetch — the only external boundary (LLM HTTP calls go through here)
const mockFetch = vi.fn();
vi.stubGlobal('fetch', withModelDiscovery(mockFetch));

const baseConfig: LLMRuntimeConfig = {
  provider: 'ollama',
  baseUrl: 'http://localhost:11434',
  model: 'llama3',
};

const defaultCurrency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };

const defaultOptions = {
  format: 'pdf' as const,
  defaultCurrency,
  fileName: 'test.pdf',
  llmConfig: baseConfig,
};

// ── Mock Response Helpers ──────────────────────────────────────────────────────

// The prompt sent in fetch call N (Ollama generate posts { prompt } as JSON body).
function fetchPrompt(callIndex: number): string {
  const body = JSON.parse(mockFetch.mock.calls[callIndex][1].body as string);
  return body.prompt as string;
}

function ollamaJson(llmOutput: string) {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve({
      response: llmOutput,
      prompt_eval_count: 10,
      eval_count: 20,
    }),
    text: () => Promise.resolve(JSON.stringify({ response: llmOutput })),
  });
}

// Ollama wire shape for a generation cut by the num_predict cap: done_reason
// "length". The response body is whatever partial JSON the model managed.
function ollamaTruncated(llmOutput: string) {
  const body = {
    response: llmOutput,
    prompt_eval_count: 10,
    eval_count: 20,
    done: true,
    done_reason: 'length',
  };
  return Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

// ── LLM Payload Builders ───────────────────────────────────────────────────────

function bankSummaryJson(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    statementDate: '2024-01-15',
    openingBalance: 10000,
    closingBalance: 5000,
    ...overrides,
  });
}

function ccSummaryJson(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    statementDate: '2024-01-15',
    totalDue: 5000,
    minimumDue: 500,
    creditLimit: 100000,
    previousBalance: 4000,
    purchasesAndCharges: 2000,
    paymentsReceived: 1000,
    ...overrides,
  });
}

function transactionsJson(txns?: Array<Record<string, unknown>>) {
  const transactions = txns ?? [
    { date: '2024-01-15', description: 'Amazon Purchase', amount: 99.99, type: 'debit' },
  ];
  // Baseline fixtures enumerate source-body rows in source order. Scenarios with
  // headers/chunks supply explicit absolute references; missing-reference failures
  // use raw JSON so this valid-response builder cannot conceal the tested error.
  return JSON.stringify({ transactions: transactions.map((row, index) => ({ sourceLine: index + 1, ...row })) });
}

describe('numbered extraction response ownership', () => {
  const source = 'Date||Description||Debit||Credit\n27/07/2025||SPACESHIP.COM* 8GVSOX||2693.29||';
  const good = { sourceLine: 2, date: '2025-07-27', sourceDateText: '27/07/2025',
    description: 'SPACESHIP.COM* 8GVSOX', amount: 2693.29, type: 'debit', localCurrency: 'INR',
    originalCurrency: 'USD', originalAmount: 31.08, isInternationalTransaction: true };
  it('retries an unlinked response without publishing it, preserving the numbered source', async () => {
    const bad = { ...good, sourceLine: undefined, amount: 31.08, originalAmount: undefined, originalCurrency: undefined };
    mockFetch.mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(JSON.stringify({ transactions: [bad] })))
      .mockResolvedValueOnce(ollamaJson(transactionsJson([good])));
    const result = await processStatement(source, { ...defaultOptions, statementType: 'bank' });
    expect(result.success).toBe(true);
    expect(result.data?.transactions.map(row => row.amount)).toEqual([2693.29]);
    expect(fetchPrompt(2)).toContain('sourceLine must identify');
    expect(fetchPrompt(2)).toContain('2||27/07/2025||SPACESHIP.COM* 8GVSOX||2693.29||');
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });
  it('excludes the last parsed but rejected response after all attempts fail', async () => {
    const bad = JSON.stringify({ transactions: [{ ...good, sourceLine: undefined, amount: 31.08 }] });
    mockFetch.mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(bad)).mockResolvedValueOnce(ollamaJson(bad)).mockResolvedValueOnce(ollamaJson(bad));
    const result = await processStatement(source, { ...defaultOptions, statementType: 'bank' });
    expect(result.success).toBe(false);
    expect(result.data?.transactions ?? []).toEqual([]);
    expect(result.errors.join(' ')).toContain('sourceLine must identify');
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });
  it.each(['bank', 'credit_card'] as const)('%s does not retry or discard a section for cross-chunk disagreement after rollback', async statementType => {
    const lines = Array.from({ length: 300 }, (_, index) => `Statement supporting information ${index + 1}`);
    lines[175] = '27/07/2025||SPACESHIP.COM* 8GVSOX||USD 31.08||INR 2693.29';
    const accepted = { ...good, sourceLine: 176 };
    // Restore the pre-conflict-gate behavior. The selected amount is not
    // asserted to be financially correct; this test proves zero extra calls.
    lines[199] = '28/07/2025||New purchase||INR 100';
    const changed = JSON.stringify({ transactions: [{ ...accepted, amount: 31.08, confidence: 1 },
      { ...good, sourceLine: 200, date: '2025-07-28', description: 'New purchase', amount: 100 }] });
    mockFetch.mockResolvedValueOnce(ollamaJson(statementType === 'bank' ? bankSummaryJson() : ccSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(transactionsJson([accepted])))
      .mockResolvedValueOnce(ollamaJson(changed));
    const result = await processStatement(lines.join('\n'), { ...defaultOptions, statementType });
    expect(result.success).toBe(true);
    expect(result.data?.transactions.map(row => [row.sourceLine, row.amount])).toEqual([[176, 31.08], [200, 100]]);
    expect(result.data?.sourceMetadata?.extractionFailures ?? []).toEqual([]);
    expect(result.data?.sourceMetadata?.failedChunks ?? []).toEqual([]);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });
  it('rejects an injected context header as a transaction reference in the later chunk', async () => {
    const lines = Array.from({ length: 300 }, (_, index) => `Statement supporting information ${index + 1}`);
    lines[0] = 'Date||Description||Amount';
    lines[1] = '27/07/2025||SPACESHIP.COM* 8GVSOX||2693.29';
    const header = '1||Date||Description||Amount';
    const bad = JSON.stringify({ transactions: [{ ...good, sourceLine: 1 }] });
    mockFetch.mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(JSON.stringify({ transactions: [good], tableHeader: header })))
      .mockResolvedValueOnce(ollamaJson(bad)).mockResolvedValueOnce(ollamaJson(bad))
      .mockResolvedValueOnce(ollamaJson(JSON.stringify({ transactions: [] })));
    const result = await processStatement(lines.join('\n'), { ...defaultOptions, statementType: 'bank' });
    expect(result.data?.transactions.map(row => row.sourceLine)).toEqual([2]);
    expect(fetchPrompt(2)).toContain(header + '\n176||');
    expect(fetchPrompt(3)).toContain('sourceLine must identify');
    expect(result.data?.sourceMetadata?.extractionFailures).toEqual([]);
    expect(mockFetch).toHaveBeenCalledTimes(5);
  });
  it('keeps a wrapped overlap transaction at its original starting line and rejects a start outside the split body', async () => {
    const lines = Array.from({ length: 300 }, (_, index) => `Statement supporting information ${index + 1}`);
    lines[175] = '27/07/2025||SPACESHIP.COM*||2693.29';
    lines[176] = '8GVSOX wrapped reference';
    const wrapped = { ...good, sourceLine: 176, description: 'SPACESHIP.COM* 8GVSOX wrapped reference' };
    mockFetch.mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(transactionsJson([wrapped])))
      // An unavailable start must not be relabelled as a continuation row.
      .mockResolvedValueOnce(ollamaJson(transactionsJson([{ ...wrapped, sourceLine: 168 }])))
      .mockResolvedValueOnce(ollamaJson(transactionsJson([wrapped])));
    const result = await processStatement(lines.join('\n'), { ...defaultOptions, statementType: 'bank' });
    expect(result.data?.transactions.map(row => [row.sourceLine, row.description])).toEqual([[176, wrapped.description]]);
    expect(fetchPrompt(2)).toContain('176||27/07/2025||SPACESHIP.COM*||2693.29\n177||8GVSOX wrapped reference');
    expect(fetchPrompt(3)).toContain('sourceLine must identify');
    expect(result.data?.sourceMetadata?.extractionFailures).toEqual([]);
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });
});

function typeDetectionJson(type: 'bank' | 'credit_card', confidence = 0.95) {
  return JSON.stringify({
    type,
    confidence,
    reason: 'Detected from content analysis',
    bankName: 'HDFC',
  });
}

// ── Scenario Setup Helpers ─────────────────────────────────────────────────────

function setupBankFetch(txns?: Array<Record<string, unknown>>, summary?: string) {
  setTestContext({
    contextLength: undefined,
    source: 'settings_cache',
    provider: 'ollama',
    modelId: 'llama3',
  });
  mockFetch
    .mockResolvedValueOnce(ollamaJson(summary ?? bankSummaryJson()))
    .mockResolvedValueOnce(ollamaJson(transactionsJson(txns)));
}

function setupCCFetch(txns?: Array<Record<string, unknown>>, summary?: string) {
  setTestContext({
    contextLength: undefined,
    source: 'settings_cache',
    provider: 'ollama',
    modelId: 'llama3',
  });
  mockFetch
    .mockResolvedValueOnce(ollamaJson(summary ?? ccSummaryJson()))
    .mockResolvedValueOnce(ollamaJson(transactionsJson(txns)))
    .mockResolvedValueOnce(ollamaJson(JSON.stringify({ cashback: null, rewardPoints: null })));
}

it('A-11 does not create opening/closing values from reversed running balances', async () => {
  setupBankFetch([
    { date: '2025-10-11', description: 'Money received', amount: 100, type: 'credit', balance: 1000 },
    { date: '2025-10-10', description: 'Grocery purchase', amount: 100, type: 'debit', balance: 900 },
  ], bankSummaryJson({ openingBalance: null, closingBalance: null }));
  const result = await processStatement('11/10/2025 Money received 100 CR 1000\n10/10/2025 Grocery purchase 100 DR 900',
    { ...defaultOptions, statementType: 'bank' });
  expect(result.data?.statementSummary).toMatchObject({ openingBalance: null, closingBalance: null });
  expect(result.data?.transactions.map(row => row.amount)).toEqual([100, 100]);
});

it.each(['ascending', 'descending', 'same-day', 'missing-balance'])(
  'A-11 labelled endpoints do not depend on %s transaction order/balances', async scenario => {
    let rows = [
      { date: '2025-10-10', description: 'Grocery purchase', amount: 100, type: 'debit', balance: 900 as number | null },
      { date: '2025-10-11', description: 'Money received', amount: 100, type: 'credit', balance: 1000 as number | null },
    ];
    if (scenario === 'descending') rows = rows.slice().reverse();
    if (scenario === 'same-day') rows = rows.map(row => ({ ...row, date: '2025-10-10' }));
    if (scenario === 'missing-balance') rows = rows.map(row => ({ ...row, balance: null }));
    setupBankFetch(rows, bankSummaryJson({ openingBalance: 1000, closingBalance: 1000 }));
    const result = await processStatement(rows.map(row => `${row.date}||${row.description}||${row.amount}`).join('\n'), { ...defaultOptions, statementType: 'bank' });
    expect(result.success).toBe(true);
    expect(result.data?.statementSummary).toMatchObject({ openingBalance: 1000, closingBalance: 1000 });
    expect(result.data?.transactions.map(row => row.description)).toEqual(rows.map(row => row.description));
    expect(result.data?.warnings.some(warning => /first transaction balance|last transaction balance/.test(warning))).toBe(false);
  });

it('A-11 unavailable balance evidence survives real review reload, recheck and finalization', async () => {
  setupBankFetch([
    { date: '2025-10-10', description: 'Grocery purchase', amount: 100, type: 'debit', balance: 900 },
  ], bankSummaryJson({ openingBalance: null, closingBalance: null }));
  const result = await processStatement('10/10/2025 Grocery purchase 100 DR 900', { ...defaultOptions, statementType: 'bank' });
  if (!result.data) throw Error('Expected real extraction bundle');
  const bundle = attachVerificationToExtractionBundle(result.data);
  if (!bundle.currency || !bundle.verificationReport) throw Error('Expected currency and report');
  const reviewed = bundle.transactions.map(row => row.cloneWith({
    category: 'groceries', transactionSubType: 'purchase', categorizedBy: CategorizedBy.Manual, reviewReasons: [],
  }));
  useTransactionStore.setState({ transactions: [], bankSummaries: [] });
  try {
    reviewSessionRepository.save({ transactions: reviewed, currency: bundle.currency, format: bundle.format,
      statementType: bundle.statementType, fileName: bundle.fileName, parseDate: bundle.parseDate,
      statementSummary: bundle.statementSummary, verificationReport: bundle.verificationReport, warnings: bundle.warnings });
    const restored = reviewSessionRepository.load();
    if (!restored) throw Error('Expected real reloaded review');
    const rechecked = recheckReviewTotals(restored, restored.transactions);
    if (!rechecked) throw Error('Expected rechecked report');
    expect(verificationChecks(rechecked)).toMatchObject({ unavailable: true, failed: false, passed: false });
    expect(rechecked.reconciliation.computed).toBeUndefined();
    vi.useFakeTimers(); // Prevent scheduled post-import jobs from executing.
    await finalizeReviewImport(restored.transactions, {
      addTransactions: useTransactionStore.getState().addTransactions,
      addBankSummary: useTransactionStore.getState().addBankSummary,
    });
    await useTransactionStore.persist.rehydrate();
    expect(useTransactionStore.getState().transactions).toHaveLength(1);
    expect(useTransactionStore.getState().bankSummaries[0]).toMatchObject({ openingBalance: null, closingBalance: null });
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
    useTransactionStore.setState({ transactions: [], bankSummaries: [] });
    reviewSessionRepository.clear();
  }
});

beforeEach(() => {
  vi.clearAllMocks();
  mockFetch.mockReset();
  // Exhausting a controlled response queue is a test failure, not a network
  // outage to retry. Abort at this genuine boundary so fixture errors fail fast.
  mockFetch.mockRejectedValue(new DOMException('Unexpected extra LLM request in test', 'AbortError'));
  // Default: no cached context window in settings
  setTestContext({
    contextLength: undefined,
    source: 'settings_cache',
    provider: 'ollama',
    modelId: 'llama3',
  });
});
afterEach(() => vi.unstubAllEnvs());

// ── Tests ──────────────────────────────────────────────────────────────────────

describe('A-21 checked summary through extraction and retry', () => {
  it('retries a numeric bank identity and preserves the corrected leading-zero string', async () => {
    mockFetch.mockResolvedValueOnce(ollamaJson(bankSummaryJson({ accountNumber: 1234 })))
      .mockResolvedValueOnce(ollamaJson(bankSummaryJson({ accountNumber: '00001234', bankName: 'Example Bank' })))
      .mockResolvedValueOnce(ollamaJson(transactionsJson()));
    const result = await processStatement('Bank statement', { ...defaultOptions, statementType: 'bank' });
    expect(fetchPrompt(1)).toContain('summary.accountNumber must be text or null');
    expect(result.success).toBe(true);
    expect(result.data?.statementSummary).toMatchObject({ accountNumber: '00001234', bankName: 'Example Bank' });
  });

  it('uses the corrected card identity when constructing canonical transaction metadata', async () => {
    mockFetch.mockResolvedValueOnce(ollamaJson(ccSummaryJson({ cardIssuer: { name: 'Example' } })))
      .mockResolvedValueOnce(ollamaJson(ccSummaryJson({ cardIssuer: 'Example', cardLastFour: '0001' })))
      .mockResolvedValueOnce(ollamaJson(transactionsJson()))
      .mockResolvedValueOnce(ollamaJson(JSON.stringify({ cashback: null, rewardPoints: null })));
    const result = await processStatement('Credit card statement', { ...defaultOptions, statementType: 'credit_card' });
    expect(fetchPrompt(1)).toContain('summary.cardIssuer must be text or null');
    expect(result.success).toBe(true);
    expect(result.data?.transactions[0]).toMatchObject({ cardIssuer: 'Example', cardLastFour: '0001' });
  });

  it('retries an invalid suffix and preserves leading zeroes from the corrected summary', async () => {
    mockFetch.mockResolvedValueOnce(ollamaJson(ccSummaryJson({ cardLastFour: 'B-1234' })))
      .mockResolvedValueOnce(ollamaJson(ccSummaryJson({ cardLastFour: '0001' })))
      .mockResolvedValueOnce(ollamaJson(transactionsJson()))
      .mockResolvedValueOnce(ollamaJson(JSON.stringify({ cashback: null, rewardPoints: null })));
    const result = await processStatement('Card ending 0001', { ...defaultOptions, statementType: 'credit_card' });
    expect(fetchPrompt(1)).toContain('summary.cardLastFour must be exactly four digits as text or null');
    expect(result.success).toBe(true);
    expect(result.data?.statementSummary).toMatchObject({ cardLastFour: '0001' });
    expect(result.data?.transactions[0]).toMatchObject({ cardLastFour: '0001' });
    expect(result.data?.warnings.join(' ')).not.toContain('last four digits');
  });

  it.each([12, 'B-1234', '****', ''])('discards only the invalid final card digits (%j)', async cardLastFour => {
    const invalid = ccSummaryJson({ cardLastFour, cardIssuer: 'Earlier Bank' });
    mockFetch.mockResolvedValueOnce(ollamaJson(invalid)).mockResolvedValueOnce(ollamaJson(invalid))
      .mockResolvedValueOnce(ollamaJson(ccSummaryJson({ cardLastFour, cardIssuer: 'Example Bank' })))
      .mockResolvedValueOnce(ollamaJson(transactionsJson()))
      .mockResolvedValueOnce(ollamaJson(JSON.stringify({ cashback: null })));
    const result = await processStatement('Statement', { ...defaultOptions, statementType: 'credit_card' });
    expect(fetchPrompt(2)).toContain('summary.cardLastFour');
    expect(result.success).toBe(true);
    expect(result.data?.statementSummary).toMatchObject({ cardIssuer: 'Example Bank', cardLastFour: null });
    expect(result.data?.transactions[0].cardIssuer).toBe('Example Bank');
    expect(result.data?.transactions[0].cardLastFour).toBeUndefined();
    for (const messages of [result.warnings, result.data?.warnings]) {
      expect(messages?.filter(message => message.includes('last four digits'))).toHaveLength(1);
    }
  });

  it('never recovers an earlier summary when the last reply is unreadable', async () => {
    const invalid = ccSummaryJson({ cardLastFour: 'B-1234' });
    mockFetch.mockResolvedValueOnce(ollamaJson(invalid)).mockResolvedValueOnce(ollamaJson(invalid))
      .mockResolvedValueOnce(ollamaJson('not JSON')).mockResolvedValueOnce(ollamaJson(transactionsJson()))
      .mockResolvedValueOnce(ollamaJson(JSON.stringify({ cashback: null })));
    const result = await processStatement('Statement', { ...defaultOptions, statementType: 'credit_card' });
    expect(result.success).toBe(false);
    expect(result.data).toBeNull();
    expect(result.errors.join(' ')).toContain('Invalid JSON');
  });

  it.each([
    ['bank', bankSummaryJson({ bankName: {} })],
    ['credit_card', ccSummaryJson({ cardIssuer: {} })],
    ['credit_card', ccSummaryJson({ cardLastFour: 'B-1234', cardIssuer: {} })],
  ] as const)('never publishes malformed %s identity after retries are exhausted (case %#)', async (statementType, invalid) => {
    mockFetch.mockResolvedValueOnce(ollamaJson(invalid)).mockResolvedValueOnce(ollamaJson(invalid))
      .mockResolvedValueOnce(ollamaJson(invalid)).mockResolvedValueOnce(ollamaJson(transactionsJson()));
    if (statementType === 'credit_card') mockFetch.mockResolvedValueOnce(ollamaJson(JSON.stringify({ cashback: null })));
    const result = await processStatement('Statement', { ...defaultOptions, statementType });
    expect(result.success).toBe(false);
    expect(result.data).toBeNull();
    expect(result.errors.join(';')).toMatch(/summary\.(bankName|cardIssuer)/);
  });
});

describe('A-08 normalized Unicode reaches extraction and verification', () => {
  it.each(['bank', 'credit_card'] as const)('retains names and geometry mapping for %s', async statementType => {
    const rows = [{ date: '2025-11-02', description: 'Café नमस्ते', amount: 100, type: 'debit', sourceLine: 3 }];
    if (statementType === 'bank') setupBankFetch(rows); else setupCCFetch(rows);
    const source = '\u0000\n一\nDate||Description||Amount\n2025-11-02||Café नमस्ते||100.00';
    const normalized = '一\nDate||Description||Amount\n2025-11-02||Café नमस्ते||100.00';
    const tables = [{ headerLineIndex: 2, dataRowLineIndexes: [3], columns: [] }];
    const result = await processStatement(source, { ...defaultOptions, statementType }, tables);
    expect(result.success).toBe(true);
    expect(fetchPrompt(1)).toContain('1||一');
    expect(fetchPrompt(1)).toContain(statementType === 'bank' ? '2||Date||Description||Amount' : '2||[1] "Date"');
    expect(fetchPrompt(1)).toContain('Café नमस्ते');
    expect(result.data?.rawText).toBe(normalized);
    expect(result.data?.verificationInputs?.rawText).toBe(normalized);
    expect(result.data?.transactions[0].description).toBe('Café नमस्ते');
    expect(result.data?.transactions[0].sourceLine).toBe(3);
  });
});

describe('A-05 extraction direction and description contracts', () => {
  it.each(['bank', 'credit_card'] as const)('preserves normalized directions and complete descriptions through %s review reload', async statementType => {
    const rows = [
      { date: '2025-09-02', description: '  Purchase reference 123  ', type: ' DEBIT ', amount: 100 },
      { date: '2025-09-03', description: '  Refund reference 456  ', type: 'CREDIT', amount: 40, merchant: null },
    ];
    if (statementType === 'bank') setupBankFetch(rows); else setupCCFetch(rows);
    const result = await processStatement('Transactions\nRewards summary', { ...defaultOptions, statementType });
    expect(result.success).toBe(true);
    const bundle = result.data!;
    const snapshot = (transactions: typeof bundle.transactions) => transactions.map(t => [t.description, t.amount, t.type]);
    const expected = [[rows[0].description, 100, 'debit'], [rows[1].description, 40, 'credit']];
    expect(snapshot(bundle.transactions)).toEqual(expected);
    const classified = applyCategorizationResults(bundle.transactions, bundle.transactions.map(t => ({
      id: t.id, classificationStatus: 'resolved' as const,
      transactionSubType: t.type === 'debit' ? 'purchase' as const : 'refund' as const,
      category: 'shopping', confidence: .98, source: 'ai' as const,
    })));
    expect(snapshot(classified)).toEqual(expected);
    reviewSessionRepository.save({ ...bundle, transactions: classified, currency: defaultCurrency });
    expect(snapshot(reviewSessionRepository.load()!.transactions)).toEqual(expected);
  });

  const invalidFields = [
    { name: 'missing direction', fields: { type: null }, error: 'type must be "debit" or "credit"' },
    { name: 'blank description', fields: { description: '  ' }, error: 'description must be a nonblank string' },
  ];
  it.each(invalidFields)('retries $name without silently accepting valid siblings as a complete response', async ({ fields, error }) => {
    const valid = { date: '2025-09-02', description: 'Valid sibling', type: 'debit', amount: 100 };
    const corrected = { date: '2025-09-03', description: 'Corrected refund', type: 'credit', amount: 40 };
    setupBankFetch([valid, { ...corrected, ...fields }]);
    mockFetch.mockResolvedValueOnce(ollamaJson(transactionsJson([valid, corrected])));
    const result = await processStatement('2025-01-01||First transaction||100\n2025-01-02||Second transaction||200', { ...defaultOptions, statementType: 'bank' });
    expect(result.success).toBe(true);
    expect(result.data!.transactions.map(t => [t.amount, t.type])).toEqual([[100, 'debit'], [40, 'credit']]);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(fetchPrompt(2)).toContain(error);
  });
  it.each(invalidFields)('fails the import if $name remains unresolved after all retries', async ({ fields, error }) => {
    const rows = [{ date: '2025-09-02', description: 'Unresolved fields', type: 'credit', amount: 100, ...fields }];
    setupBankFetch(rows);
    mockFetch.mockResolvedValue(ollamaJson(transactionsJson(rows)));
    try {
      const result = await processStatement('Transactions', { ...defaultOptions, statementType: 'bank' });
      expect(result.success).toBe(false);
      expect(result.data).toBeNull();
      expect(result.errors.join(' ')).toContain(error);
      expect(mockFetch).toHaveBeenCalledTimes(4);
    } finally { mockFetch.mockReset(); }
  });
});

describe('A-04 PDF date preservation', () => {
  it.each(['bank', 'credit_card'] as const)(
    'preserves validated dates through %s extraction, classification, editing and review reload', async statementType => {
      const dates = ['02/09/2025', '20/09/2025', '09/20/2025', '2025-09-02', '2 September 2025'];
      const rows = dates.map((date, i) => ({ date, description: `Date example ${i}`, amount: 100 + i, type: 'debit' }));
      if (statementType === 'bank') setupBankFetch(rows); else setupCCFetch(rows);
      const result = await processStatement(dates.map((date, i) => `${date}||Date example ${i}||${100 + i}`).join('\n') + '\nRewards summary', { ...defaultOptions, statementType });
      expect(result.success).toBe(true);
      const bundle = result.data!;
      const snapshot = (transactions: typeof bundle.transactions) => transactions.map(t =>
        [t.date.getFullYear(), t.date.getMonth(), t.date.getDate(), t.amount]);
      const expected = [[2025, 8, 2, 100], [2025, 8, 20, 101], [2025, 8, 20, 102], [2025, 8, 2, 103], [2025, 8, 2, 104]];
      expect(snapshot(bundle.transactions)).toEqual(expected);
      const classified = applyCategorizationResults(bundle.transactions, bundle.transactions.map(t => ({
        id: t.id, classificationStatus: 'resolved' as const, transactionSubType: 'purchase' as const,
        category: 'shopping', confidence: .98, source: 'ai' as const,
      })));
      const reviewed = classified.map(t => t.cloneWith({ description: 'Reviewed', categorizedBy: CategorizedBy.Manual }));
      reviewSessionRepository.save({ ...bundle, transactions: reviewed, currency: defaultCurrency });
      expect(snapshot(reviewSessionRepository.load()!.transactions)).toEqual(expected);
      expect(mockFetch).toHaveBeenCalledTimes(statementType === 'bank' ? 2 : 3);
    });

  it('retries an invalid extracted date and uses the corrected date without guessing', async () => {
    setupBankFetch([{ date: '2025-02-30', description: 'Date retry', amount: 100, type: 'debit' }]);
    mockFetch.mockResolvedValueOnce(ollamaJson(transactionsJson([
      { date: '20/09/2025', description: 'Date retry', amount: 100, type: 'debit' },
    ])));
    const result = await processStatement('20/09/2025 Date retry 100.00', { ...defaultOptions, statementType: 'bank' });
    expect(result.success).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(fetchPrompt(2)).toContain('date "2025-02-30" is invalid');
    const date = result.data!.transactions[0].date;
    expect([date.getFullYear(), date.getMonth(), date.getDate()]).toEqual([2025, 8, 20]);
  });

  it('fails rather than importing when every date-repair attempt remains invalid', async () => {
    const invalid = [{ date: '2025-02-30', description: 'Unresolved date', amount: 100, type: 'debit' }];
    setupBankFetch(invalid);
    mockFetch.mockResolvedValue(ollamaJson(transactionsJson(invalid)));
    try {
      const result = await processStatement('Unresolved date 100.00', { ...defaultOptions, statementType: 'bank' });
      expect(result.success).toBe(false);
      expect(result.data).toBeNull();
      expect(result.errors.join(' ')).toContain('date "2025-02-30" is invalid');
      expect(mockFetch).toHaveBeenCalledTimes(4); // Summary, then three transaction attempts.
    } finally {
      // Do not leave a default response behind for other tests using clearAllMocks.
      mockFetch.mockReset();
    }
  });
});

describe('processStatement — routing', () => {
  it.each(['bank', 'credit_card'] as const)('%s transports optional merchant without changing count, financial fields or pass count', async (statementType) => {
    const rows = [
      { date: '2024-01-15', description: 'APPLETON HOTEL REF:123456', merchant: 'APPLETON HOTEL', amount: 100, type: 'debit', sourceLine: 1 },
      { date: '2024-01-16', description: 'Account charge', merchant: null, amount: 20, type: 'debit', sourceLine: 2 },
    ];
    if (statementType === 'bank') setupBankFetch(rows); else setupCCFetch(rows);
    const text = '1||APPLETON HOTEL REF:123456||100\n2||Account charge||20' +
      (statementType === 'credit_card' ? '\nRewards summary' : '');
    const result = await processStatement(text, {
      ...defaultOptions, statementType,
    });
    expect(result.success).toBe(true);
    expect(result.data?.transactions).toHaveLength(2);
    expect(result.data?.transactions.map(t => [t.description, t.merchant, t.amount, t.type, t.sourceLine])).toEqual([
      [rows[0].description, 'APPLETON HOTEL', 100, 'debit', 1],
      [rows[1].description, undefined, 20, 'debit', 2],
    ]);
    expect(mockFetch).toHaveBeenCalledTimes(statementType === 'bank' ? 2 : 3);
    expect(fetchPrompt(1)).toContain('MERCHANT IDENTIFICATION');
  });
  it('uses explicit statementType, skipping type detection', async () => {
    setupBankFetch();

    const result = await processStatement('raw bank statement text', {
      ...defaultOptions,
      statementType: 'bank',
    });

    expect(result.success).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2); // summary + transactions, no type detection
  });

  it('surfaces summary context overflow as a hard error, not a silent warning', async () => {
    // Small context window + large statement → summary prompt overflows. The retry
    // engine's pre-flight guard sets contextOverflow=true and bails before any LLM
    // call. pipeline must push this to errors[] (success=false), not warnings[],
    // so it propagates to the user instead of silently producing empty balances.
    setTestContext({
      contextLength: 500,
      source: 'settings_cache',
      provider: 'ollama',
      modelId: 'llama3',
    });
    // No fetch mock needed — the overflow guard must prevent any LLM call.
    mockFetch.mockResolvedValue(ollamaJson('unexpected — guard should prevent this call'));

    const largeText = 'x'.repeat(5000);
    const result = await processStatement(largeText, {
      ...defaultOptions,
      statementType: 'bank', // skip type detection (its guard would also trip)
    });

    expect(result.success).toBe(false);
    const overflowError = result.errors.find((e) => e.includes("exceeds the model's context window"));
    expect(overflowError).toBeDefined();
    expect(overflowError).toContain('500');
    // Crucially NOT a warning — verify the overflow message is absent from warnings.
    expect(result.warnings.some((w) => w.includes("exceeds the model's context window"))).toBe(false);
  });

  it('accepts bank auto-detection at the 0.8 confidence threshold', async () => {
    mockFetch
      .mockResolvedValueOnce(ollamaJson(typeDetectionJson('bank', 0.8)))
      .mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(transactionsJson()));

    const result = await processStatement('raw bank text', defaultOptions);

    expect(result.success).toBe(true);
    expect(result.data?.statementType).toBe('bank');
    expect(mockFetch).toHaveBeenCalledTimes(3); // type detection + summary + transactions
    expect(fetchPrompt(0)).toContain('Analyze this document and determine whether it is a BANK statement or a CREDIT CARD statement.');
  });

  it('requires manual selection and sends no extraction request just below the 0.8 threshold', async () => {
    mockFetch
      .mockResolvedValueOnce(ollamaJson(typeDetectionJson('bank', 0.799)));

    // Low-confidence detection is a recoverable outcome: the pipeline throws a
    // ManualTypeSelectionError (propagated unwrapped, not a generic success:false)
    // so the upload UI can catch it via isManualTypeSelectionError and re-prompt
    // the user for an explicit type.
    await expect(processStatement('raw text', defaultOptions))
      .rejects.toBeInstanceOf(ManualTypeSelectionError);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('throws ManualTypeSelectionError when type detection omits confidence', async () => {
    // A missing confidence must not bypass the 0.8 gate. `undefined < 0.8` is false
    // (NaN comparison), so without producer coercion the pipeline would silently
    // accept the type and proceed; detectStatementType normalizes a missing
    // confidence to 0, which trips the gate.
    mockFetch
      .mockResolvedValueOnce(ollamaJson(JSON.stringify({ type: 'bank' })));

    await expect(processStatement('raw text', defaultOptions))
      .rejects.toBeInstanceOf(ManualTypeSelectionError);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('returns pipeline failure on fetch error during type detection', async () => {
    // All fetch calls reject (type detection)
    mockFetch.mockRejectedValue(new Error('Connection refused'));

    const result = await processStatement('raw text', defaultOptions);

    expect(result.success).toBe(false);
    expect(result.errors[0]).toContain('Pipeline failed');
  });
});

describe('processStatement — credit card path', () => {
  it('connects raw, canonical and ledger currency snapshots without keeping extra ledger metadata', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubEnv('DEBUG_LOGGING', 'true');
    useTransactionStore.getState().clearAll();
    try {
      setupCCFetch([{ date: '2024-01-15', sourceLine: 2, description: 'Private merchant', amount: 852.58,
        type: 'debit', localCurrency: 'INR', originalCurrency: 'USD', originalAmount: 9.65, isInternationalTransaction: true }]);
      const result = await processStatement('Transactions with rewards\n15/01/2024 Private merchant USD 9.65 INR 852.58', { ...defaultOptions, statementType: 'credit_card' });
      expect(result.success).toBe(true);
      useTransactionStore.getState().addTransactions(result.data!.transactions);
      await useTransactionStore.persist.rehydrate();
      const snapshots = log.mock.calls.filter(([, event]) => event === 'currency evidence').map(([, , encoded]) =>
        JSON.parse(String(encoded)) as { stage: string; runId?: string; rows: Array<{ id: string; sourceLine: number; billedCurrency: string; originalAmount: number }> });
      const raw = snapshots.find(s => s.stage === 'cc_transactions: parsed')!;
      const validated = snapshots.find(s => s.stage === 'cc_transactions: validated')!;
      const canonical = snapshots.find(s => s.stage === 'canonical transactions')!;
      const stored = snapshots.find(s => s.stage === 'ledger accepted')!;
      const reloaded = snapshots.find(s => s.stage === 'ledger rehydrated')!;
      expect(raw.runId).toBeTruthy();
      expect(validated.runId).toBe(raw.runId);
      expect(canonical.runId).toBe(raw.runId);
      expect(raw.rows[0]).toMatchObject({ sourceLine: 2, billedCurrency: 'INR', originalAmount: 9.65 });
      expect(canonical.rows[0].id).toBe(result.data!.transactions[0].id);
      expect(stored.rows).toEqual(canonical.rows);
      expect(reloaded.rows).toEqual(canonical.rows);
      expect(JSON.stringify(snapshots)).not.toContain('Private merchant');
      expect(JSON.stringify(useTransactionStore.getState().transactions[0].toJSON())).not.toContain(raw.runId!);
    } finally {
      log.mockRestore();
      vi.unstubAllEnvs();
      useTransactionStore.getState().clearAll();
    }
  });

  it.each(['bank', 'credit_card'] as const)('preserves independent billed/original fields through %s processing, classification, review and persisted reload', async statementType => {
    const rows = [
      { date: '2024-01-15', sourceLine: 2, description: 'Foreign purchase A', amount: 851.26, type: 'debit', localCurrency: 'INR', originalCurrency: 'USD', originalAmount: 9.65, isInternationalTransaction: true },
      { date: '2024-01-15', sourceLine: 3, description: 'Foreign purchase A', amount: 851.26, type: 'debit', localCurrency: 'INR', originalCurrency: 'USD', originalAmount: 9.65, isInternationalTransaction: true },
      { date: '2024-01-16', sourceLine: 4, description: 'Foreign charge', amount: 64.86, type: 'debit', localCurrency: 'INR', originalCurrency: 'USD', originalAmount: 0.75, isInternationalTransaction: true },
      { date: '2024-01-16', sourceLine: 5, description: 'Local purchase', amount: 300, type: 'debit', localCurrency: 'INR', isInternationalTransaction: false },
    ];
    sessionStorage.clear();
    useTransactionStore.getState().clearAll();
    vi.useFakeTimers();
    try {
      if (statementType === 'bank') setupBankFetch(rows); else setupCCFetch(rows);
      const result = await processStatement(['Transactions with rewards', ...rows.map(row =>
        `${row.date} ${row.description} ${row.amount}`)].join('\n'), { ...defaultOptions, statementType });
      expect(result.success).toBe(true);
      const bundle = result.data!;
      const expected = rows.map(t => [t.amount, t.localCurrency, t.originalCurrency, t.originalAmount, t.isInternationalTransaction]);
      const snapshot = (transactions: typeof bundle.transactions) => transactions.map(t =>
        [t.amount, t.localCurrency.code, t.originalCurrency?.code, t.originalAmount, t.isInternational]);
      expect(snapshot(bundle.transactions)).toEqual(expected);
      expect(bundle.transactions).toHaveLength(4); // Equal purchases on different source lines are not duplicates.
      const classified = applyCategorizationResults(bundle.transactions, bundle.transactions.map(t => ({
        id: t.id, classificationStatus: 'resolved' as const, transactionSubType: 'purchase' as const,
        category: 'shopping', confidence: 0.98, source: 'ai' as const,
      })));
      expect(snapshot(classified)).toEqual(expected);
      const reviewed = classified.map(t => t.cloneWith({ description: 'Reviewed description', categorizedBy: CategorizedBy.Manual, reviewReasons: [] }));
      reviewSessionRepository.save({ transactions: reviewed, currency: defaultCurrency, format: 'pdf', statementType,
        fileName: 'synthetic.pdf', parseDate: new Date(), statementSummary: null, warnings: [] });
      const restored = reviewSessionRepository.load()!;
      expect(snapshot(restored.transactions)).toEqual(expected);
      await finalizeReviewImport(restored.transactions, { addTransactions: useTransactionStore.getState().addTransactions });
      expect(snapshot(useTransactionStore.getState().transactions)).toEqual(expected);
      const stored = JSON.parse(localStorage.getItem('transaction-storage')!);
      expect(stored.state.transactions.map((t: { amount: number; localCurrency: { code: string }; originalCurrency?: { code: string }; originalAmount?: number; isInternational: boolean }) =>
        [t.amount, t.localCurrency.code, t.originalCurrency?.code, t.originalAmount, t.isInternational])).toEqual(expected);
      useTransactionStore.setState({ transactions: [] });
      localStorage.setItem('transaction-storage', JSON.stringify(stored));
      await useTransactionStore.persist.rehydrate();
      expect(snapshot(useTransactionStore.getState().transactions)).toEqual(expected);
    } finally {
      useTransactionStore.getState().clearAll();
      reviewSessionRepository.clear();
      vi.useRealTimers();
    }
  });

  it('does not silently repair incorrect or missing model currency fields during conversion', async () => {
    setupCCFetch([
      { date: '2024-01-15', description: 'Incorrect model metadata', amount: 851.26, type: 'debit', localCurrency: 'USD', originalCurrency: 'USD', originalAmount: 851.26, isInternationalTransaction: true },
      { date: '2024-01-16', description: 'Missing model metadata', amount: 857.01, type: 'debit', localCurrency: 'USD', originalCurrency: null, originalAmount: null, isInternationalTransaction: true },
    ]);
    const result = await processStatement('Transactions\nRewards summary', { ...defaultOptions, statementType: 'credit_card' });
    expect(result.success).toBe(true);
    const transactions = result.data!.transactions;
    expect(transactions[0]).toMatchObject({ amount: 851.26, localCurrency: { code: 'USD' }, originalCurrency: { code: 'USD' }, originalAmount: 851.26 });
    expect(transactions[1].localCurrency.code).toBe('USD');
    expect(transactions[1].originalCurrency).toBeUndefined();
    expect(transactions[1].originalAmount).toBeNull();
    expect(result.data!.warnings.some(w => w.includes('missing originalCurrency'))).toBe(true);
  });

  it.each([
    { cardIssuer: 'Issuer A', cardLastFour: '1234' },
    { cardIssuer: 'Issuer A', cardLastFour: null },
    { cardIssuer: null, cardLastFour: '1234' },
    { cardIssuer: null, cardLastFour: null },
  ])('retains extracted card identity without inventing missing fields: $cardIssuer / $cardLastFour', async identity => {
    const inputRows = [
      { date: '2024-01-15', description: 'Purchase', amount: 100, type: 'debit', transactionSubType: 'purchase', sourceLine: 2 },
      { date: '2024-01-16', description: 'Refund', amount: 20, type: 'credit', transactionSubType: 'refund', sourceLine: 3 },
    ];
    setupCCFetch(inputRows, ccSummaryJson(identity));
    const result = await processStatement('Credit card rewards\n15/01/2024 Purchase 100\n16/01/2024 Refund 20 Cr', { ...defaultOptions, statementType: 'credit_card' });
    expect(result.success).toBe(true);
    const transactions = result.data!.transactions;
    expect(transactions.map(t => [t.cardIssuer, t.cardLastFour])).toEqual([
      [identity.cardIssuer ?? undefined, identity.cardLastFour ?? undefined],
      [identity.cardIssuer ?? undefined, identity.cardLastFour ?? undefined],
    ]);
    expect(transactions.map(t => [t.description, t.amount, t.type, t.transactionSubType, t.sourceLine])).toEqual([
      // Extraction uses unconfirmed direction-based placeholders; classification supplies refund later.
      ['Purchase', 100, 'debit', 'purchase', 2], ['Refund', 20, 'credit', 'income', 3],
    ]);
    const classified = applyCategorizationResults(transactions, transactions.map(t => ({ id: t.id,
      transactionSubType: t.type === 'debit' ? 'purchase' : 'refund', category: 'shopping', confidence: 0.95, source: 'ai' })));
    expect(aggregateByCard(classified)[0]).toMatchObject({
      label: identity.cardIssuer && identity.cardLastFour ? 'Issuer A ****1234' : 'Unknown card', amount: 80,
    });
  });

  it('keeps two statement identities separate through review edits, saving and transaction-store reload', async () => {
    sessionStorage.clear();
    useTransactionStore.setState({ transactions: [], bankSummaries: [] });
    useCreditCardStore.setState({ statements: [] });
    vi.useFakeTimers();
    try {
      for (const [issuer, suffix, amount] of [['Issuer A', '1234', 100], ['Issuer B', '5678', 200]] as const) {
        setupCCFetch([{ date: '2024-01-15', description: 'Purchase', amount, type: 'debit', transactionSubType: 'purchase' }],
          ccSummaryJson({ cardIssuer: issuer, cardLastFour: suffix }));
        const result = await processStatement('credit card statement with rewards', { ...defaultOptions, statementType: 'credit_card' });
        expect(result.success).toBe(true);
        const bundle = result.data!;
        if (!bundle.currency) throw new Error('Expected the extracted statement currency');
        const reviewed = bundle.transactions.map(t => t.cloneWith({ description: 'Reviewed purchase',
          category: 'shopping', categorizedBy: CategorizedBy.Manual, reviewReasons: [] }));
        reviewSessionRepository.save({ transactions: reviewed, currency: bundle.currency,
          format: bundle.format, statementType: bundle.statementType, fileName: bundle.fileName,
          parseDate: bundle.parseDate, statementSummary: bundle.statementSummary, warnings: bundle.warnings });
        const restored = reviewSessionRepository.load()!;
        expect(restored.transactions[0]).toMatchObject({ cardIssuer: issuer, cardLastFour: suffix });
        await finalizeReviewImport(restored.transactions, {
          addTransactions: useTransactionStore.getState().addTransactions,
          addCreditCardStatement: useCreditCardStore.getState().addStatement,
        });
      }
      await useTransactionStore.persist.rehydrate();
      expect(aggregateByCard(useTransactionStore.getState().transactions).map(t => [t.label, t.amount])).toEqual([
        ['Issuer B ****5678', 200], ['Issuer A ****1234', 100],
      ]);
      expect(useCreditCardStore.getState().statements.map(s => [s.cardIssuer, s.cardLastFour])).toEqual([
        ['Issuer A', '1234'], ['Issuer B', '5678'],
      ]);
    } finally {
      // Let the scheduled job release its pending timer; manual rows are not recategorized.
      await vi.advanceTimersByTimeAsync(5000);
      vi.clearAllTimers();
      vi.useRealTimers();
      useTransactionStore.setState({ transactions: [], bankSummaries: [] });
      useCreditCardStore.setState({ statements: [] });
      reviewSessionRepository.clear();
    }
  });

  it('does not attach card identity to bank transactions', async () => {
    setupBankFetch();
    const result = await processStatement('bank statement', { ...defaultOptions, statementType: 'bank' });
    expect(result.success).toBe(true);
    expect(result.data!.transactions[0].cardIssuer).toBeUndefined();
    expect(result.data!.transactions[0].cardLastFour).toBeUndefined();
  });

  it('extracts summary, transactions, and rewards for credit card', async () => {
    // Text must include "cashback" or "reward" to trigger rewards prompt
    setupCCFetch();

    const result = await processStatement('credit card statement with cashback rewards', {
      ...defaultOptions,
      statementType: 'credit_card',
    });

    expect(result.success).toBe(true);
    expect(result.data?.transactions).toHaveLength(1);
    expect(result.data?.statementType).toBe('credit_card');
    expect(result.data?.statementSummary).toBeDefined();
    expect(mockFetch).toHaveBeenCalledTimes(3); // summary + transactions + rewards
  });

  it('does not call rewards prompt for bank type', async () => {
    setupBankFetch();

    await processStatement('raw bank text', {
      ...defaultOptions,
      statementType: 'bank',
    });

    expect(mockFetch).toHaveBeenCalledTimes(2); // summary + transactions only
  });

  it('skips rewards extraction when text has no rewards keywords', async () => {
    mockFetch
      .mockResolvedValueOnce(ollamaJson(ccSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(transactionsJson()));
    // No third mock — buildRewardsPrompt returns '' when text lacks reward/cashback/points

    const result = await processStatement('credit card statement with charges and payments', {
      ...defaultOptions,
      statementType: 'credit_card',
    });

    expect(result.success).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2); // summary + transactions, no rewards
  });

  it('strips reasoning field from canonical transactions', async () => {
    const txnsWithReasoning = [
      { date: '2024-01-15', description: 'CC PAYMENT VIA NEFT', amount: 5000, type: 'credit', transactionSubType: 'bill_payment', reasoning: 'NEFT payment detected' },
      { date: '2024-01-16', description: 'AMAZON.IN', amount: 1299, type: 'debit', transactionSubType: 'purchase', reasoning: 'Merchant purchase' },
    ];
    setupCCFetch(txnsWithReasoning);

    const result = await processStatement(txnsWithReasoning.map(row => `${row.date} ${row.description} ${row.amount}`).join('\n') + '\nCashback', {
      ...defaultOptions,
      statementType: 'credit_card',
    });

    expect(result.success).toBe(true);
    expect(result.data?.transactions).toHaveLength(2);
    for (const txn of result.data?.transactions ?? []) {
      expect(txn).not.toHaveProperty('reasoning');
    }
  });
});

describe('processStatement — verification inputs', () => {
  it('builds bank verification inputs with opening/closing balance', async () => {
    setupBankFetch();

    const result = await processStatement('raw bank text', {
      ...defaultOptions,
      statementType: 'bank',
    });

    expect(result.success).toBe(true);
    expect(result.data?.verificationInputs).toBeDefined();
    expect(result.data?.verificationInputs?.kind).toBe('bank');
    const vi = result.data?.verificationInputs as { meta: Record<string, unknown>; summary: unknown };
    expect(vi.meta.openingBalance).toBe(10000);
    expect(vi.meta.closingBalance).toBe(5000);
    expect(vi.meta.currency).toBe('INR');
    expect(vi.summary).toBeDefined();
  });

  it('retains inconsistent labelled summary values for review instead of inventing replacements', async () => {
    // An inconsistent summary must remain a real discrepancy, not be rewritten
    // using balances derived from the same transaction set being verified.
    const txns = [
      { date: '2024-01-10', description: 'Purchase A', amount: 1000, type: 'debit', balance: 9000 },
      { date: '2024-01-11', description: 'Purchase B', amount: 1000, type: 'debit', balance: 8000 },
    ];
    const scrambledSummary = bankSummaryJson({ openingBalance: 99999, closingBalance: 88888 });
    setupBankFetch(txns, scrambledSummary);

    const result = await processStatement(txns.map(row => `${row.date} ${row.description} ${row.amount} ${row.balance}`).join('\n'), {
      ...defaultOptions,
      statementType: 'bank',
    });

    expect(result.success).toBe(true);
    const vi = result.data?.verificationInputs as { meta: Record<string, unknown> };
    expect(vi.meta.openingBalance).toBe(99999);
    expect(vi.meta.closingBalance).toBe(88888);
    if (!result.data) throw Error('Expected bank bundle');
    const checked = attachVerificationToExtractionBundle(result.data);
    expect(checked.verificationReport?.reconciliation.passed).toBe(false);
    expect(checked.verificationReport?.reconciliation.difference).toBe(9111);
  });

  it('builds credit card verification inputs with totalDue and payments', async () => {
    setupCCFetch();

    const result = await processStatement('credit card statement with cashback', {
      ...defaultOptions,
      statementType: 'credit_card',
    });

    expect(result.success).toBe(true);
    expect(result.data?.verificationInputs?.kind).toBe('credit_card');
    const vi = result.data?.verificationInputs as { meta: Record<string, unknown>; summary: unknown };
    expect(vi.meta.totalDue).toBe(5000);
    expect(vi.meta.previousBalance).toBe(4000);
    expect(vi.meta.paymentsReceived).toBe(1000);
  });

  it('preserves absent balances as unavailable verification evidence after summary normalization', async () => {
    const minimalSummary = JSON.stringify({ statementDate: '2024-01-15' });
    mockFetch
      .mockResolvedValueOnce(ollamaJson(minimalSummary))
      .mockResolvedValueOnce(ollamaJson(transactionsJson()));

    const result = await processStatement('raw bank text', {
      ...defaultOptions,
      statementType: 'bank',
    });

    expect(result.success).toBe(true);
    expect(result.data?.verificationInputs?.kind).toBe('bank');
    expect(result.data?.verificationInputs?.meta).toMatchObject({ openingBalance: undefined, closingBalance: undefined });
    if (!result.data) throw new Error('Expected extraction bundle');
    const verified = attachVerificationToExtractionBundle(result.data);
    if (!verified.verificationReport) throw new Error('Expected unavailable verification report');
    expect(verificationChecks(verified.verificationReport).balance).toBe('unavailable');
  });
});

describe('processStatement — extraction bundle', () => {
  it('fails pipeline when transactions are invalid', async () => {
    const invalidTxns = [
      { date: '2024-01-15', description: 'Bad Txn', amount: -50, type: 'debit' },
    ];
    // Summary succeeds, then transactions fail validation 3 times (retry engine retries)
    mockFetch
      .mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(transactionsJson(invalidTxns)))
      .mockResolvedValueOnce(ollamaJson(transactionsJson(invalidTxns)))
      .mockResolvedValueOnce(ollamaJson(transactionsJson(invalidTxns)));

    const result = await processStatement('raw bank text', {
      ...defaultOptions,
      statementType: 'bank',
    });

    expect(result.success).toBe(false);
    expect(result.errors[0]).toContain('Transaction extraction failed');
    expect(result.data).toBeNull();
  });

  it('carries duplicate warnings from merge engine', async () => {
    const duplicateTxns = [
      { date: '2024-01-15', description: 'Amazon Purchase India', amount: 99.99, type: 'debit' },
      { date: '2024-01-15', description: 'Amazon Purchase India', amount: 99.99, type: 'debit' },
    ];
    setupBankFetch(duplicateTxns);

    const result = await processStatement(duplicateTxns.map(row => `${row.date} ${row.description} ${row.amount}`).join('\n'), {
      ...defaultOptions,
      statementType: 'bank',
    });

    expect(result.success).toBe(true);
    expect(result.data?.warnings.some(w => w.includes('potential duplicate'))).toBe(true);
  });

  it('resolves currency from default when transactions have no localCurrency', async () => {
    setupBankFetch();

    const result = await processStatement('raw bank text', {
      ...defaultOptions,
      statementType: 'bank',
    });

    expect(result.success).toBe(true);
    expect(result.data?.currency).toEqual(defaultCurrency);
  });

  it('resolves currency from transaction localCurrency when present', async () => {
    const txnsWithLocalCurrency = [
      { date: '2024-01-15', description: 'Amazon.com Purchase', amount: 99.99, type: 'debit', localCurrency: 'USD' },
    ];
    setupBankFetch(txnsWithLocalCurrency);

    const result = await processStatement('raw bank text', {
      ...defaultOptions,
      statementType: 'bank',
    });

    expect(result.success).toBe(true);
    expect(result.data?.currency).toEqual({ code: 'USD', symbol: '$', name: 'US Dollar' });
  });
});

describe('processStatement — warning branches', () => {
  it('fails the import when credit card summary extraction fails', async () => {
    // Summary: 3 invalid-JSON responses (MAX_RETRIES exhausted). Summary failure is now a
    // hard error (spec §9) — balances are essential, so the import fails even though the
    // transaction/rewards calls that follow would otherwise succeed.
    const invalidSummaryResponse = 'NOT VALID JSON {{{';
    mockFetch
      .mockResolvedValueOnce(ollamaJson(invalidSummaryResponse))
      .mockResolvedValueOnce(ollamaJson(invalidSummaryResponse))
      .mockResolvedValueOnce(ollamaJson(invalidSummaryResponse))
      .mockResolvedValueOnce(ollamaJson(transactionsJson()))
      .mockResolvedValueOnce(ollamaJson(JSON.stringify({ cashback: null, rewardPoints: null })));

    const result = await processStatement('credit card statement with cashback', {
      ...defaultOptions,
      statementType: 'credit_card',
    });

    expect(result.success).toBe(false);
    expect(result.errors.some(e => e.includes('Summary extraction failed'))).toBe(true);
  });

  it('fails the import when bank summary extraction fails', async () => {
    const invalidSummaryResponse = 'NOT VALID JSON {{{';
    mockFetch
      .mockResolvedValueOnce(ollamaJson(invalidSummaryResponse))
      .mockResolvedValueOnce(ollamaJson(invalidSummaryResponse))
      .mockResolvedValueOnce(ollamaJson(invalidSummaryResponse))
      .mockResolvedValueOnce(ollamaJson(transactionsJson()));

    const result = await processStatement('raw bank text', {
      ...defaultOptions,
      statementType: 'bank',
    });

    expect(result.success).toBe(false);
    expect(result.errors.some(e => e.includes('Summary extraction failed'))).toBe(true);
  });

  it('warns on partial extraction when transactions succeed with errors', async () => {
    // In the chunked path, if some chunks succeed but have issues, the pipeline
    // reports partial extraction. To trigger chunking, text must exceed 12000 chars.
    // We'll use a line-threshold approach with 300+ lines (> 250 threshold).
    const longLines = Array.from({ length: 300 }, (_, i) => `Line ${i + 1}: some transaction data here`);
    const longText = longLines.join('\n');

    // Chunk plan will create 2 chunks (300 lines / 180 target = 2 chunks with overlap)
    // First chunk: valid transactions with a noise row (produces a warning)
    const chunk1Txns = [
      { date: '2024-01-15', description: 'Opening Balance', amount: 100, type: 'debit' },
      { date: '2024-01-16', description: 'Valid Purchase', amount: 50, type: 'debit' },
    ];
    // Second chunk: valid transactions
    const chunk2Txns = [
      { date: '2024-02-01', description: 'Another Purchase', amount: 75, type: 'debit', sourceLine: 200 },
    ];

    // Bank summary + 2 chunk extraction calls
    mockFetch
      .mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(transactionsJson(chunk1Txns)))
      .mockResolvedValueOnce(ollamaJson(transactionsJson(chunk2Txns)));

    const result = await processStatement(longText, {
      ...defaultOptions,
      statementType: 'bank',
    });

    // The "Opening Balance" row is filtered as noise (becomes a warning, not error).
    // Chunked path with hasUsableData=true moves chunk errors to warnings.
    expect(result.success).toBe(true);
    expect(result.data?.transactions.map(row => row.amount)).toEqual([50, 75]);
    expect(result.data?.sourceMetadata?.extractionFailures).toEqual([]);
  });

  it('warns when rewards extraction fails for credit card', async () => {
    const invalidRewardsResponse = 'BROKEN JSON }}}';
    mockFetch
      .mockResolvedValueOnce(ollamaJson(ccSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(transactionsJson()))
      // Rewards: 3 invalid responses (MAX_RETRIES)
      .mockResolvedValueOnce(ollamaJson(invalidRewardsResponse))
      .mockResolvedValueOnce(ollamaJson(invalidRewardsResponse))
      .mockResolvedValueOnce(ollamaJson(invalidRewardsResponse));

    const result = await processStatement('credit card statement with cashback rewards', {
      ...defaultOptions,
      statementType: 'credit_card',
    });

    expect(result.success).toBe(true);
    expect(result.data?.transactions).toHaveLength(1);
    expect(result.warnings.some(w => w.includes('Rewards extraction had issues'))).toBe(true);
  });
});

describe('processStatement — bank chunked extraction', () => {
  it('chunks long text and merges transactions from multiple chunks', async () => {
    // Build text that exceeds the 12000-char threshold (char_threshold path)
    const longLine = 'Transaction data line with sufficient content to build up character count for threshold testing';
    const longText = Array.from({ length: 250 }, (_, i) => `${longLine} #${i + 1}`).join('\n');
    // Verify text exceeds 12000 chars so chunking is triggered
    expect(longText.length).toBeGreaterThan(12000);

    const chunk1Txns = [
      { date: '2024-01-10', description: 'Grocery Store', amount: 45.50, type: 'debit' },
      { date: '2024-01-12', description: 'Gas Station', amount: 60.00, type: 'debit' },
    ];
    const chunk2Txns = [
      { date: '2024-01-20', description: 'Salary Deposit', amount: 5000, type: 'credit', sourceLine: 200 },
    ];

    mockFetch
      .mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(transactionsJson(chunk1Txns)))
      .mockResolvedValueOnce(ollamaJson(transactionsJson(chunk2Txns)));

    const result = await processStatement(longText, {
      ...defaultOptions,
      statementType: 'bank',
    });

    expect(result.success).toBe(true);
    expect(result.data?.transactions).toHaveLength(3);
    // Verify all transactions from both chunks are present
    const descriptions = result.data?.transactions.map(t => t.description) ?? [];
    expect(descriptions).toContain('Grocery Store');
    expect(descriptions).toContain('Gas Station');
    expect(descriptions).toContain('Salary Deposit');
  });

  it('returns failure when all chunks fail extraction', async () => {
    const longLine = 'Transaction data line with sufficient content to build up character count for threshold testing';
    const longText = Array.from({ length: 250 }, (_, i) => `${longLine} #${i + 1}`).join('\n');

    const brokenResponse = 'BROKEN JSON }}}';
    mockFetch
      .mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      // Chunk 1: 3 failed retries
      .mockResolvedValueOnce(ollamaJson(brokenResponse))
      .mockResolvedValueOnce(ollamaJson(brokenResponse))
      .mockResolvedValueOnce(ollamaJson(brokenResponse))
      // Chunk 2: 3 failed retries
      .mockResolvedValueOnce(ollamaJson(brokenResponse))
      .mockResolvedValueOnce(ollamaJson(brokenResponse))
      .mockResolvedValueOnce(ollamaJson(brokenResponse));

    const result = await processStatement(longText, {
      ...defaultOptions,
      statementType: 'bank',
    });

    expect(result.success).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    // No transactions extracted (empty array or null)
    expect((result.data?.transactions ?? []).length).toBe(0);
  });

  it('recovers partial data when some chunks fail', async () => {
    const longLine = 'Transaction data line with sufficient content to build up character count for threshold testing';
    const longText = Array.from({ length: 250 }, (_, i) => `${longLine} #${i + 1}`).join('\n');

    const brokenResponse = 'BROKEN JSON }}}';
    const chunk1Txns = [
      { date: '2024-01-10', description: 'Surviving Txn', amount: 45.50, type: 'debit' },
    ];

    mockFetch
      .mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      // Chunk 1 succeeds
      .mockResolvedValueOnce(ollamaJson(transactionsJson(chunk1Txns)))
      // Chunk 2: 3 failed retries
      .mockResolvedValueOnce(ollamaJson(brokenResponse))
      .mockResolvedValueOnce(ollamaJson(brokenResponse))
      .mockResolvedValueOnce(ollamaJson(brokenResponse));

    const result = await processStatement(longText, {
      ...defaultOptions,
      statementType: 'bank',
    });

    // hasUsableData=true (1 txn survived), so success=true with chunk errors as warnings
    expect(result.success).toBe(true);
    expect(result.data?.transactions).toHaveLength(1);
    expect(result.data?.transactions[0].description).toBe('Surviving Txn');
    // Chunk 2 failures should appear in warnings (moved from errors)
    expect(result.warnings.length).toBeGreaterThan(0);
  });
});

describe('processStatement — credit card chunks large statements', () => {
  it('chunks credit card statements when text exceeds thresholds', async () => {
    // Build text exceeding both thresholds (12K chars, 250 lines), including rewards keywords
    const longLine = 'Credit card transaction data with cashback rewards points earned';
    const longText = Array.from({ length: 300 }, (_, i) => `${longLine} #${i + 1}`).join('\n');
    expect(longText.length).toBeGreaterThan(12000);

    // CC path with chunking: summary + 2 chunk transactions + rewards = 4 calls
    mockFetch
      .mockResolvedValueOnce(ollamaJson(ccSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(transactionsJson()))
      .mockResolvedValueOnce(ollamaJson(transactionsJson([{ date: '2024-01-15', description: 'Later purchase', amount: 20, type: 'debit', sourceLine: 200 }])))
      .mockResolvedValueOnce(ollamaJson(JSON.stringify({ cashback: null, rewardPoints: null })));

    const result = await processStatement(longText, {
      ...defaultOptions,
      statementType: 'credit_card',
    });

    expect(result.success).toBe(true);
    // CC path: summary + chunk1 transactions + chunk2 transactions + rewards = 4 calls
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });
});

describe('processStatement — error path coverage', () => {
  it('retries CC summary after validation failure (onValidationFailure callback)', async () => {
    // Parseable JSON that fails validateCCSummary (bad date format)
    const invalidCCSummary = JSON.stringify({
      statementDate: 'not-a-date',
      totalDue: 5000,
      minimumDue: 500,
      creditLimit: 100000,
      previousBalance: 4000,
    });
    mockFetch
      .mockResolvedValueOnce(ollamaJson(invalidCCSummary))    // attempt 1: fails validation → onValidationFailure fires
      .mockResolvedValueOnce(ollamaJson(ccSummaryJson()))      // attempt 2: valid
      .mockResolvedValueOnce(ollamaJson(transactionsJson()))    // transactions
      .mockResolvedValueOnce(ollamaJson(JSON.stringify({ cashback: null, rewardPoints: null }))); // rewards

    const result = await processStatement('credit card statement with cashback', {
      ...defaultOptions,
      statementType: 'credit_card',
    });

    expect(result.success).toBe(true);
    expect(result.data?.statementSummary).toBeDefined();
    // summary (2 attempts) + transactions + rewards = 4 fetch calls
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it('retries bank summary after validation failure (onValidationFailure callback)', async () => {
    const invalidBankSummary = JSON.stringify({
      statementDate: 'not-a-date',
      openingBalance: 10000,
      closingBalance: 5000,
    });
    mockFetch
      .mockResolvedValueOnce(ollamaJson(invalidBankSummary))   // attempt 1: fails validation → onValidationFailure fires
      .mockResolvedValueOnce(ollamaJson(bankSummaryJson()))     // attempt 2: valid
      .mockResolvedValueOnce(ollamaJson(transactionsJson()));    // transactions

    const result = await processStatement('raw bank text', {
      ...defaultOptions,
      statementType: 'bank',
    });

    expect(result.success).toBe(true);
    // summary (2 attempts) + transactions = 3 fetch calls
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('reports transaction extraction failure for credit card path', async () => {
    const brokenResponse = 'BROKEN JSON }}}';
    mockFetch
      .mockResolvedValueOnce(ollamaJson(ccSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(brokenResponse))  // txn attempt 1
      .mockResolvedValueOnce(ollamaJson(brokenResponse))  // txn attempt 2
      .mockResolvedValueOnce(ollamaJson(brokenResponse))  // txn attempt 3
      .mockResolvedValueOnce(ollamaJson(JSON.stringify({ cashback: null, rewardPoints: null })));

    const result = await processStatement('credit card statement with cashback', {
      ...defaultOptions,
      statementType: 'credit_card',
    });

    expect(result.success).toBe(false);
    expect(result.errors[0]).toContain('Transaction extraction failed');
  });

  it('reports partial extraction warning when some CC chunks fail', async () => {
    const longLine = 'Credit card transaction data with cashback rewards';
    const longText = Array.from({ length: 300 }, (_, i) => `${longLine} #${i + 1}`).join('\n');

    const brokenResponse = 'BROKEN JSON }}}';
    const chunk1Txns = [
      { date: '2024-01-10', description: 'CC Purchase', amount: 45.50, type: 'debit' },
    ];

    mockFetch
      .mockResolvedValueOnce(ollamaJson(ccSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(transactionsJson(chunk1Txns)))  // chunk 1: valid
      .mockResolvedValueOnce(ollamaJson(brokenResponse))                // chunk 2 attempt 1
      .mockResolvedValueOnce(ollamaJson(brokenResponse))                // chunk 2 attempt 2
      .mockResolvedValueOnce(ollamaJson(brokenResponse))                // chunk 2 attempt 3
      .mockResolvedValueOnce(ollamaJson(JSON.stringify({ cashback: null, rewardPoints: null })));

    const result = await processStatement(longText, {
      ...defaultOptions,
      statementType: 'credit_card',
    });

    expect(result.success).toBe(true);
    expect(result.data?.transactions).toHaveLength(1);
    expect(result.warnings.some(w => w.includes('Partial extraction'))).toBe(true);
  });

  it('retains only verified source references after a section exhausts validation attempts', async () => {
    const longLine = 'Transaction data line with sufficient content to build up character count for threshold testing';
    const longText = Array.from({ length: 250 }, (_, i) => `${longLine} #${i + 1}`).join('\n');

    // Parseable JSON that fails validateTransactions (negative amount)
    const invalidChunkTxns = [
      { date: '2024-01-15', description: 'Invalid Amount', amount: -50, type: 'debit' },
    ];
    const chunk2Txns = [
      { date: '2024-02-01', description: 'Valid Purchase', amount: 75, type: 'debit', sourceLine: 200 },
    ];

    mockFetch
      .mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      // Chunk 1: 3 attempts with parseable but invalid data
      .mockResolvedValueOnce(ollamaJson(transactionsJson(invalidChunkTxns)))
      .mockResolvedValueOnce(ollamaJson(transactionsJson(invalidChunkTxns)))
      .mockResolvedValueOnce(ollamaJson(transactionsJson(invalidChunkTxns)))
      // Chunk 2: valid
      .mockResolvedValueOnce(ollamaJson(transactionsJson(chunk2Txns)));

    const result = await processStatement(longText, {
      ...defaultOptions,
      statementType: 'bank',
    });

    expect(result.success).toBe(true);
    expect(result.data?.transactions.map(row => row.sourceLine)).toEqual([200]);
    expect(result.data?.sourceMetadata?.extractionFailures).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledTimes(5);
  });

  it('keeps different source occurrences with the same description and different amounts', async () => {
    const longLine = 'Transaction data line with sufficient content to build up character count for threshold testing';
    const longText = Array.from({ length: 250 }, (_, i) => `${longLine} #${i + 1}`).join('\n');

    // Same date/type/description, different amounts across chunks → distinct transactions, both kept
    const chunk1Txns = [
      { date: '2024-01-15', description: 'Amazon Purchase', amount: 100, type: 'debit', confidence: 0.9 },
    ];
    const chunk2Txns = [
      { date: '2024-01-15', description: 'Amazon Purchase', amount: 150, type: 'debit', confidence: 0.7, sourceLine: 200 },
    ];

    mockFetch
      .mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(transactionsJson(chunk1Txns)))
      .mockResolvedValueOnce(ollamaJson(transactionsJson(chunk2Txns)));

    const result = await processStatement(longText, {
      ...defaultOptions,
      statementType: 'bank',
    });

    expect(result.success).toBe(true);
    // No conflict is "resolved" (dropped) anymore — both extractions survive.
    expect(result.warnings.some(w => w.includes('Chunk overlap: resolved'))).toBe(false);
    expect(result.data?.transactions).toHaveLength(2);
  });
});

describe('processStatement — type detection bankName forwarding', () => {
  it('forwards bankName from type detection to extraction', async () => {
    const detectedType = typeDetectionJson('bank', 0.95);
    // Override the default bankName in the type detection response
    const detectedWithType = JSON.parse(detectedType);
    detectedWithType.bankName = 'SBI';
    const typeDetectionResponse = JSON.stringify(detectedWithType);

    mockFetch
      .mockResolvedValueOnce(ollamaJson(typeDetectionResponse))
      .mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(transactionsJson()));

    const result = await processStatement('raw bank text', defaultOptions);

    expect(result.success).toBe(true);
    // The pipeline succeeded with type detection + summary + transactions
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(fetchPrompt(1)).toContain('issued by SBI');
    expect(fetchPrompt(2)).toContain('issued by SBI');
    expect(result.data?.statementType).toBe('bank');
    expect(result.data?.transactions).toHaveLength(1);
  });
});

// ─── Row identity: numbering, geometry injection, echo, collapse ─────────────

import type { StatementTableInfo } from '@/lib/parsers/extraction/extractionTypes';

describe('processStatement — line numbering and header echo', () => {
  it('retains geometry through currency rewrites before aligning CC headers', async () => {
    const headers = [['Date', 'Description', 'Amount (INR)'], ['Date', '', 'Description', 'Amount (INR)']];
    const source = ['INR statement', '', '', headers[0].join('||'),
      '2025-09-11||Foreign USD 30.54||C 700.79', headers[1].join('||'),
      '2025-09-12||EMI||SwiggyBengaluru||14897.00', 'Rewards points 0'].join('\n');
    const tables: StatementTableInfo[] = headers.map((header, index) => ({
      headerLineIndex: 3 + index * 2, dataRowLineIndexes: [4 + index * 2],
      columns: header.map(headerText => ({ headerText, type: headerText === 'Amount (INR)' ? 'amount' : 'unknown' })),
    }));
    setupCCFetch([{ date: '2025-09-12', description: 'SwiggyBengaluru', amount: 14897, type: 'debit', sourceLine: 6 }]);
    const result = await processStatement(source, { ...defaultOptions, statementType: 'credit_card' }, tables);
    expect(result.success).toBe(true);
    expect(fetchPrompt(1)).toContain('3||[1] "Date"||[2] ""||[3] "Description"||[4] "Amount (INR)"');
    expect(fetchPrompt(1)).toContain('4||[1] "2025-09-11"||[2] ""||[3] "Foreign USD 30.54"||[4] "₹700.79"');
    expect(fetchPrompt(1)).toContain('6||[1] "2025-09-12"||[2] "EMI"||[3] "SwiggyBengaluru"');
    expect(result.data?.verificationInputs?.rawText.split('\n')[5]).toBe('2025-09-12||EMI||SwiggyBengaluru||14897.00');
    expect(result.data?.verificationInputs?.rawText).toContain('Foreign USD 30.54||₹700.79');
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('aligns repeated CC tables in one request, without altering stored or verification text', async () => {
    const headers = [['Date', 'Description', 'Amount'], ['Date', '', 'Description', 'Amount']];
    const source = [headers[0].join('||'), '2025-09-11||Merchant||10.00',
      headers[1].join('||'), '2025-09-12||EMI||SwiggyBengaluru||14897.00', 'Rewards points 0'].join('\n');
    const tables: StatementTableInfo[] = headers.map((header, index) => ({
      headerLineIndex: index * 2, dataRowLineIndexes: [index * 2 + 1],
      columns: header.map(headerText => ({ headerText, type: 'unknown' })),
    }));
    setupCCFetch([{ date: '2025-09-12', description: 'SwiggyBengaluru', amount: 14897, type: 'debit', sourceLine: 4 }]);
    const result = await processStatement(source, { ...defaultOptions, statementType: 'credit_card' }, tables);
    expect(result.success).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(3); // Summary, one extraction, rewards.
    expect(fetchPrompt(1)).toContain(formatCreditCardTransactionInput(source, tables));
    expect(fetchPrompt(1)).toContain('2||[1] "2025-09-11"||[2] ""||[3] "Merchant"');
    expect(result.data?.rawText).toBe(source);
    expect(result.data?.verificationInputs?.rawText).toBe(source);
    expect(result.data?.transactions[0].sourceLine).toBe(4);
  });

  it('indexes CC cells only for transactions, preserving the source for other passes', async () => {
    const source = 'Date||||Description||Amount\n2025-09-12||EMI||SwiggyBengaluru||14897.00\nRewards points 0';
    setupCCFetch([{ date: '2025-09-12', description: 'SwiggyBengaluru', amount: 14897, type: 'debit', sourceLine: 2 }]);
    const result = await processStatement(source, { ...defaultOptions, statementType: 'credit_card' });
    expect(result.success).toBe(true);
    expect(fetchPrompt(1)).toContain(formatCreditCardTransactionInput(source));
    expect(fetchPrompt(0)).toContain(source);
    expect(fetchPrompt(0)).not.toContain('[1] "Date"');
    expect(fetchPrompt(2)).toContain(source);
    expect(result.data?.rawText).toBe(source);
    expect(result.data?.verificationInputs?.rawText).toBe(source);
    expect(result.data?.transactions[0].sourceLine).toBe(2);
  });

  it('leaves the bank request cell representation unchanged', async () => {
    setupBankFetch();
    const source = 'Date||Description||Debit||Credit\n2025-09-12||Merchant||100||';
    await processStatement(source, { ...defaultOptions, statementType: 'bank' });
    expect(fetchPrompt(1)).toContain('1||Date||Description||Debit||Credit');
    expect(fetchPrompt(1)).not.toContain('[1] "Date"');
  });

  it.each(['geometry', 'echo'] as const)('injects an indexed CC header through the %s path', async mode => {
    const header = 'Date||||Description||Amount';
    const source = [header, ...Array.from({ length: 299 }, (_, i) => `2025-09-12||EMI||Merchant ${i}||100.00`), 'Rewards points 0'].join('\n');
    const indexedHeader = formatCreditCardTransactionInput(header);
    mockFetch
      .mockResolvedValueOnce(ollamaJson(ccSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(JSON.stringify({ transactions: [{ date: '2025-09-12', description: 'Merchant 1', amount: 100, type: 'debit', sourceLine: 3 }], tableHeader: indexedHeader })))
      .mockResolvedValueOnce(ollamaJson(transactionsJson([{ date: '2025-09-12', description: 'Merchant 198', amount: 100, type: 'debit', sourceLine: 200 }])))
      .mockResolvedValueOnce(ollamaJson(JSON.stringify({ cashback: null, rewardPoints: null })));
    const tables = mode === 'geometry'
      ? [{ headerLineIndex: 0, dataRowLineIndexes: Array.from({ length: 299 }, (_, i) => i + 1), columns: [] }]
      : undefined;
    const result = await processStatement(source, { ...defaultOptions, statementType: 'credit_card' }, tables);
    expect(result.success).toBe(true);
    expect(fetchPrompt(2)).toContain(indexedHeader + '\n176||[1]');
  });

  it('numbers every line of the transactions input (single-shot path)', async () => {
    setupBankFetch();

    const result = await processStatement('Bank statement text\nwith two lines', {
      ...defaultOptions,
      statementType: 'bank',
    });

    expect(result.success).toBe(true);
    const prompt = fetchPrompt(1); // call 0 = summary, call 1 = transactions
    expect(prompt).toContain('\n1||Bank statement text');
    expect(prompt).toContain('\n2||with two lines');
  });

  it('does not regenerate an overlapping chunk when its model metadata differs', async () => {
    const longLine = 'Transaction data line with sufficient content to build up character count for threshold testing';
    const longText = Array.from({ length: 250 }, (_, i) => `${longLine} #${i + 1}`).join('\n');

    // Line 176 belongs to both chunks. A metadata disagreement must not
    // trigger regeneration after the conflict-retry implementation is removed.
    const chunk1Txns = [
      { date: '2024-01-15', description: 'AMAZON', amount: 99.99, type: 'debit', sourceLine: 176, confidence: 0.9 },
    ];
    const chunk2Txns = [
      { date: '2024-01-15', description: 'AMAZON', amount: 99.99, type: 'debit', sourceLine: 176, originalCurrency: 'USD', originalAmount: 99.99, confidence: 0.99 },
    ];

    mockFetch
      .mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(transactionsJson(chunk1Txns)))
      .mockResolvedValueOnce(ollamaJson(transactionsJson(chunk2Txns)));

    const result = await processStatement(longText, { ...defaultOptions, statementType: 'bank' });

    expect(result.success).toBe(true);
    expect(result.data?.transactions).toHaveLength(1);
    expect(result.data?.transactions[0].sourceLine).toBe(176);
    expect(result.data?.transactions[0].originalCurrency?.code).toBe('USD');
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('injects a verified echoed header into the next chunk', async () => {
    const longLine = 'Transaction data line with sufficient content to build up character count for threshold testing';
    const longText = Array.from({ length: 250 }, (_, i) => `${longLine} #${i + 1}`).join('\n');
    const headerLine = '2||' + longLine + ' #2';

    const chunk1 = [
      { date: '2024-01-15', description: 'First', amount: 10, type: 'debit', sourceLine: 1 },
    ];
    const chunk2 = [
      { date: '2024-01-20', description: 'Second', amount: 20, type: 'debit', sourceLine: 200 },
    ];

    mockFetch
      .mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(JSON.stringify({ transactions: chunk1, tableHeader: headerLine })))
      .mockResolvedValueOnce(ollamaJson(transactionsJson(chunk2)));

    const result = await processStatement(longText, { ...defaultOptions, statementType: 'bank' });

    expect(result.success).toBe(true);
    // Chunk 2's prompt embeds `header + '\n' + chunk 2 text`. Static chunking
    // (180-line target, five-line overlap) puts chunk 2's first line at number 176.
    expect(fetchPrompt(2)).toContain(headerLine + '\n176||');
    // Chunk 1 got no injection — its text starts with line 1, not the header.
    expect(fetchPrompt(1)).not.toContain(headerLine + '\n1||');
  });

  it('does not inject a garbled echo', async () => {
    const longLine = 'Transaction data line with sufficient content to build up character count for threshold testing';
    const longText = Array.from({ length: 250 }, (_, i) => `${longLine} #${i + 1}`).join('\n');

    const chunk1 = [{ date: '2024-01-15', description: 'First', amount: 10, type: 'debit', sourceLine: 1 }];
    const chunk2 = [{ date: '2024-01-20', description: 'Second', amount: 20, type: 'debit', sourceLine: 200 }];

    mockFetch
      .mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(JSON.stringify({ transactions: chunk1, tableHeader: '999||NOT A REAL LINE' })))
      .mockResolvedValueOnce(ollamaJson(transactionsJson(chunk2)));

    const result = await processStatement(longText, { ...defaultOptions, statementType: 'bank' });

    expect(result.success).toBe(true);
    expect(fetchPrompt(2).includes('999||NOT A REAL LINE')).toBe(false);
  });
});

describe('processStatement — geometry header injection', () => {
  it('injects the geometry header line into a chunk that covers table rows but not the header', async () => {
    // 300 lines → static chunking (2 chunks, 180-line target). The table header
    // sits on line 3 (0-based index 2), rows below it.
    const longText = [
      'Statement of Account',
      '',
      'Date||Description||Amount',
      ...Array.from({ length: 297 }, (_, i) => `02/04/2025||Merchant ${i + 1}||${(i + 1) * 10}`),
    ].join('\n');

    const tables: StatementTableInfo[] = [
      {
        headerLineIndex: 2,
        dataRowLineIndexes: Array.from({ length: 297 }, (_, i) => 3 + i),
        columns: [
          { headerText: 'Date', type: 'date' },
          { headerText: 'Description', type: 'description' },
          { headerText: 'Amount', type: 'amount' },
        ],
      },
    ];

    mockFetch
      .mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(transactionsJson([{ date: '2025-04-02', description: 'Merchant 1', amount: 10, type: 'debit', sourceLine: 4 }])))
      .mockResolvedValueOnce(ollamaJson(transactionsJson([{ date: '2025-04-02', description: 'Merchant 197', amount: 1970, type: 'debit', sourceLine: 200 }])));

    const result = await processStatement(longText, { ...defaultOptions, statementType: 'bank' }, tables);

    expect(result.success).toBe(true);
    // Call 0 = summary, calls 1..2 = chunks. Chunk 2 (call 2) covers rows but not
    // the header line, so its text is prefixed with the numbered header line,
    // immediately followed by chunk 2's own first line (number 176).
    const chunk2Prompt = fetchPrompt(2);
    expect(chunk2Prompt).toContain('3||Date||Description||Amount\n176||');
    // Chunk 1 contains the header naturally — no injection (its first line is 1).
    expect(fetchPrompt(1)).not.toContain('3||Date||Description||Amount\n1||');
  });

  it('skips injection when the table cannot be mapped (unmappable row indexes)', async () => {
    const longText = Array.from({ length: 300 }, (_, i) => `Line ${i + 1} content here`).join('\n');
    const tables: StatementTableInfo[] = [
      { headerLineIndex: 5, dataRowLineIndexes: [99999], columns: [] },
    ];

    mockFetch
      .mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(transactionsJson()))
      .mockResolvedValueOnce(ollamaJson(transactionsJson([{ date: '2024-01-15', description: 'Later row', amount: 20, type: 'debit', sourceLine: 200 }])));

    const result = await processStatement(longText, { ...defaultOptions, statementType: 'bank' }, tables);

    expect(result.success).toBe(true);
    expect(fetchPrompt(2).split('\n').filter(line => /^\d+\|\|/.test(line))[0]).toBe('176||Line 176 content here');
  });
});

describe.each(['bank', 'credit_card'] as const)('%s printed date verification', statementType => {
  it.each([
    ['04.07.2025', '2025-01-02', 'date_mismatch'],
    ['04/07/2025 12:30', '2025-01-02', 'date_mismatch'],
    ['04.07.25', '2025-04-07', 'date_interpretation_uncertain'],
    ['04.07.25', '2025-07-04', 'date_interpretation_uncertain'],
    ['04/07/2025', '2025-07-04', 'date_interpretation_uncertain'],
    ['04/07/2025 and 07/04/2025', '2025-01-02', 'date_interpretation_uncertain'],
  ])('checks %s against %s without changing the extracted date', async (sourceDateText, date, expected) => {
    const rows = [{ date, sourceDateText, description: 'River Cafe', amount: 12, type: 'debit', sourceLine: 2 }];
    if (statementType === 'bank') setupBankFetch(rows); else setupCCFetch(rows);
    const result = await processStatement('Date||Description||Amount\n' + sourceDateText + '||River Cafe||12.00', { ...defaultOptions, statementType });
    if (!result.data) throw new Error('Missing extraction result');
    const v = attachVerificationToExtractionBundle(result.data);
    const [review] = applyVerificationReviewReasons(v.transactions, v.verificationReport, v);
    expect(review.reviewReasons.filter(reason => reason.startsWith('date_'))).toEqual([expected]);
    expect(review.date).toEqual(new Date(date + 'T00:00:00'));
    expect(review.sourceDateText).toBe(sourceDateText);
  });
});

describe('processStatement — full-statement date-order guidance', () => {
  it.each(['bank', 'credit_card'] as const)('%s retains ambiguous dates with a soft advisory and source text', async statementType => {
    const rows = [{ date: '2025-04-07', sourceDateText: '04/07/2025', description: 'Example merchant', amount: 12, type: 'debit', sourceLine: 2 }];
    if (statementType === 'bank') setupBankFetch(rows); else setupCCFetch(rows);
    const result = await processStatement('Date||Description||Amount\n04/07/2025||Example merchant||12.00', { ...defaultOptions, statementType });
    expect(result.success).toBe(true);
    if (!result.data) throw new Error('Expected the extracted posting and source evidence');
    const verified = attachVerificationToExtractionBundle(result.data);
    const rowsInReview = applyVerificationReviewReasons(verified.transactions, verified.verificationReport, verified);
    expect(rowsInReview).toHaveLength(1);
    expect(rowsInReview[0].sourceDateText).toBe('04/07/2025');
    expect(rowsInReview[0].reviewReasons).toContain('date_interpretation_uncertain');
    expect(result.data.sourceMetadata?.extractionFailures).toEqual([]);
    expect(fetchPrompt(1)).not.toContain('report unresolved transactions through the existing droppedTransactions mechanism');
  });

  it('does not flag a recognized source-supported date, and does flag a missing copied date', async () => {
    setupBankFetch([
      { date: '2025-07-04', sourceDateText: '04/07/2025', description: 'Supported merchant', amount: 12, type: 'debit' },
      { date: '2025-07-15', description: 'No copy merchant', amount: 13, type: 'debit' },
    ]);
    const result = await processStatement('04/07/2025 Supported merchant 12\n15/07/2025 No copy merchant 13', { ...defaultOptions, statementType: 'bank' });
    if (!result.data) throw new Error('Expected both extracted postings and their source evidence');
    const verified = attachVerificationToExtractionBundle(result.data);
    const rowsInReview = applyVerificationReviewReasons(verified.transactions, verified.verificationReport, verified);
    expect(rowsInReview[0].reviewReasons).not.toContain('date_interpretation_uncertain');
    expect(rowsInReview[0].reviewReasons).not.toContain('date_unchecked');
    expect(rowsInReview[1].reviewReasons).toContain('date_interpretation_uncertain');
  });
  it.each(['bank', 'credit_card'] as const)(
    '%s retains later source-date evidence in early chunks and truncation subdivisions', async statementType => {
      const rows = Array.from({ length: 297 }, (_, index) => ({
        printedDate: index === 296 ? '15/07/2025' : '04/07/2025',
        date: index === 296 ? '2025-07-15' : '2025-07-04',
        description: `Synthetic merchant ${index}`, amount: index + 1, type: 'debit',
        sourceLine: index + 2,
      }));
      const source = ['Date||Description||Amount', ...rows.map(row =>
        `${row.printedDate}||${row.description}||${row.amount}.00`)].join('\n');
      const numbered = statementType === 'credit_card'
        ? formatCreditCardTransactionInput(source).split('\n')
        : source.split('\n').map((line, index) => `${index + 1}||${line}`);
      const transactionPrompts: string[] = [];
      mockFetch.mockImplementation((_input: unknown, init: { body: string }) => {
        const prompt: string = JSON.parse(init.body).prompt;
        const stage = extractionStage(prompt);
        if (stage === 'summary') return ollamaJson(statementType === 'bank' ? bankSummaryJson() : ccSummaryJson());
        if (stage === 'rewards') return ollamaJson('{"cashback":null,"rewardPoints":null}');
        if (stage !== 'transactions') throw new Error(`Unexpected stage ${stage}`);
        transactionPrompts.push(prompt);
        if (transactionPrompts.length === 1) return ollamaTruncated('{"transactions":[');
        const included = rows.filter(row => prompt.split('\n').includes(numbered[row.sourceLine - 1]));
        expect(included.length).toBeGreaterThan(0);
        return ollamaJson(transactionsJson(included.map(({ date, description, amount, type, sourceLine }) =>
          ({ date, description, amount, type, sourceLine }))));
      });

      const result = await processStatement(source, { ...defaultOptions, statementType });
      expect(result.success).toBe(true);
      expect(result.data?.transactions).toHaveLength(rows.length);
      expect(new Set(result.data?.transactions.map(row => row.sourceLine)).size).toBe(rows.length);
      expect(result.data?.transactions.reduce((sum, row) => sum + row.amount, 0)).toBe(44253);
      expect(transactionPrompts.length).toBeGreaterThanOrEqual(4);
      for (const prompt of transactionPrompts) {
        expect(prompt).toContain('Numeric source dates establish day/month/year');
        expect(prompt).toContain('"15/07/2025" means 2025-07-15');
      }
      expect(transactionPrompts[0]).not.toContain(numbered[297]);
      expect(transactionPrompts[1]).not.toContain(numbered[297]);
      expect(source).toContain('15/07/2025||Synthetic merchant 296||297.00');
    },
  );

  it('keeps independent date evidence for concurrent statements', async () => {
    const transactionPrompts: string[] = [];
    mockFetch.mockImplementation((_input: unknown, init: { body: string }) => {
      const prompt: string = JSON.parse(init.body).prompt;
      const stage = extractionStage(prompt);
      if (stage === 'summary') return ollamaJson(bankSummaryJson());
      if (stage !== 'transactions') throw new Error(`Unexpected stage ${stage}`);
      transactionPrompts.push(prompt);
      return ollamaJson(transactionsJson([{ date: '2025-07-15',
        description: prompt.includes('DMY merchant') ? 'DMY merchant' : 'MDY merchant', amount: 1, type: 'debit' }]));
    });
    const results = await Promise.all([
      processStatement('15/07/2025||DMY merchant||1.00', { ...defaultOptions, statementType: 'bank' }),
      processStatement('07/15/2025||MDY merchant||1.00', { ...defaultOptions, statementType: 'bank' }),
    ]);
    expect(results.every(result => result.success)).toBe(true);
    expect(transactionPrompts).toHaveLength(2);
    expect(transactionPrompts.find(prompt => prompt.includes('DMY merchant'))).toContain('Numeric source dates establish day/month/year');
    expect(transactionPrompts.find(prompt => prompt.includes('MDY merchant'))).toContain('Numeric source dates establish month/day/year');
  });
});

describe('processStatement — truncation detect-and-shrink', () => {
  it.each(['development', 'production'] as const)(
    'uses the sequential PDF default and recovers from truncation in %s', async environment => {
    vi.stubEnv('NODE_ENV', environment);
    vi.stubEnv('DEBUG_LOGGING', 'true');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      setTestContext({ contextLength: 32768, provider: 'ollama', modelId: 'llama3' });
      const rows = Array.from({ length: 28 }, (_, index) => ({
        date: '2025-04-02', description: `Shop ${index + 1}`, amount: index + 1,
        type: 'debit', sourceLine: index + 3,
      }));
      const source = ['Statement of Account', 'Date||Description||Amount',
        ...rows.map(row => `02/04/2025||${row.description}||${row.amount}.00`)].join('\n');
      const requests: number[][] = [];
      mockFetch.mockImplementation((_input: unknown, init: { body: string }) => {
        const { prompt }: { prompt: string } = JSON.parse(init.body);
        if (extractionStage(prompt) === 'summary') return ollamaJson(bankSummaryJson());
        if (extractionStage(prompt) !== 'transactions') throw new Error('Unexpected LLM stage');
        const references = [...prompt.matchAll(/^(\d+)\|\|/gm)].map(match => Number(match[1]));
        requests.push(references);
        if (requests.length === 1) return ollamaTruncated('{"transactions":[');
        return ollamaJson(transactionsJson(rows.filter(row => references.includes(row.sourceLine))));
      });

      const result = await processStatement(source, { ...defaultOptions, statementType: 'bank' });

      expect(result.success).toBe(true);
      expect(log).toHaveBeenCalledWith('[lib/parsers/pipeline.ts:runTransactionExtraction]', 'bank_transactions: chunk planner',
        expect.objectContaining({ variant: 'sequential', contextWindowTokens: 32768 }));
      expect(result.errors).toEqual([]);
      expect(result.data?.transactions.map(row => row.sourceLine)).toEqual(rows.map(row => row.sourceLine));
      expect(requests[0]).toHaveLength(30);
      expect(requests.length).toBeGreaterThan(2);
      expect(requests.slice(1).every(range => range.length < requests[0].length)).toBe(true);
      for (let index = 2; index < requests.length; index++) {
        expect(requests[index].slice(0, 5)).toEqual(requests[index - 1].slice(-5));
      }
    } finally {
      log.mockRestore();
    }
  });

  // 300 lines → static chunking, 2 chunks (180-line target). Call order:
  // 0 = summary, then chunk calls in order.
  function longText(): string {
    return [
      'Statement of Account',
      '',
      'Date||Description||Amount',
      ...Array.from({ length: 297 }, (_, i) => `02/04/2025||Merchant ${i + 1}||${(i + 1) * 10}.00`),
    ].join('\n');
  }

  it('splits a truncated chunk in half and re-extracts both halves', async () => {
    const lowerRows = [
      { date: '2025-04-02', description: 'Merchant 1', amount: 10, type: 'debit', sourceLine: 4 },
      { date: '2025-04-02', description: 'Merchant 2', amount: 20, type: 'debit', sourceLine: 5 },
    ];
    const upperRows = [
      { date: '2025-04-02', description: 'Merchant 88', amount: 880, type: 'debit', sourceLine: 91 },
      { date: '2025-04-02', description: 'Merchant 89', amount: 890, type: 'debit', sourceLine: 92 },
    ];
    const chunk2Rows = [
      { date: '2025-04-02', description: 'Merchant 200', amount: 2000, type: 'debit', sourceLine: 203 },
    ];
    mockFetch
      .mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      // Chunk 1 truncates at the output cap (cut mid-JSON, done_reason length).
      .mockResolvedValueOnce(ollamaTruncated('{"transactions":[{"date":"2025-04-02"'))
      // The two halves succeed.
      .mockResolvedValueOnce(ollamaJson(transactionsJson(lowerRows)))
      .mockResolvedValueOnce(ollamaJson(transactionsJson(upperRows)))
      // Chunk 2 succeeds normally.
      .mockResolvedValueOnce(ollamaJson(transactionsJson(chunk2Rows)));

    const result = await processStatement(longText(), { ...defaultOptions, statementType: 'bank' });

    expect(result.success).toBe(true);
    expect(result.errors).toEqual([]);
    // One summary + truncated chunk1 + its two halves + chunk2 = 5 calls.
    // Exactly one attempt on the truncated call (no blind retries).
    expect(mockFetch).toHaveBeenCalledTimes(5);
    const [summary, parent, lower, upper, next] = mockFetch.mock.calls.map(([, init]) => new Headers(init.headers));
    expect(parent.get('X-Import-Run')).toBeTruthy();
    expect(summary.get('X-Import-Run')).toBe(parent.get('X-Import-Run'));
    expect(parent.get('X-Extraction-Cause')).toBe('initial');
    for (const child of [lower, upper]) {
      expect(child.get('X-Extraction-Cause')).toBe('output-truncation-split');
      expect(child.get('X-Extraction-Parent')).toBe(parent.get('X-Extraction-Work'));
      expect(child.get('X-Extraction-Attempt')).toBe('1');
    }
    expect(lower.get('X-Extraction-Work')).not.toBe(upper.get('X-Extraction-Work'));
    expect(next.get('X-Extraction-Cause')).toBe('initial');
    const descriptions = result.data?.transactions.map((t: { description: string }) => t.description) ?? [];
    for (const row of [...lowerRows, ...upperRows, ...chunk2Rows]) {
      expect(descriptions, `row "${row.description}" recovered after split`).toContain(row.description);
    }
    // Negative: the truncated first attempt was NOT salvaged as rows — the
    // recovered set comes from the halves only, and no error was swallowed.
    expect(result.data?.transactions).toHaveLength(5);
  });

  it('splits a truncated single request in two when capacity is unknown', async () => {
    // Small statement (single-shot territory), > 24 lines so the fallback split applies.
    const text = [
      'Statement of Account',
      'Date||Description||Amount',
      ...Array.from({ length: 28 }, (_, i) => `02/04/2025||Merchant ${i + 1}||${(i + 1) * 10}.00`),
    ].join('\n');
    const half1Rows = [{ date: '2025-04-02', description: 'Merchant 1', amount: 10, type: 'debit', sourceLine: 3 }];
    const half2Rows = [{ date: '2025-04-02', description: 'Merchant 14', amount: 140, type: 'debit', sourceLine: 16 }];
    mockFetch
      .mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      // Single shot truncates.
      .mockResolvedValueOnce(ollamaTruncated('{"transactions":[{"date"'))
      // Both halves succeed.
      .mockResolvedValueOnce(ollamaJson(transactionsJson(half1Rows)))
      .mockResolvedValueOnce(ollamaJson(transactionsJson(half2Rows)));

    const result = await processStatement(text, { ...defaultOptions, statementType: 'bank' });

    expect(result.success).toBe(true);
    expect(result.errors).toEqual([]);
    expect(mockFetch).toHaveBeenCalledTimes(4);
    // The fallback prompts are halves, not the whole text again.
    const half1 = fetchPrompt(2);
    const half2 = fetchPrompt(3);
    expect(half1).not.toEqual(half2);
    expect(half1).toContain('18||02/04/2025||Merchant 16||160.00');
    expect(half1).not.toContain('19||02/04/2025');
    expect(half2).toContain('14||02/04/2025||Merchant 12||120.00');
    expect(half2).not.toContain('13||02/04/2025');
    const descriptions = result.data?.transactions.map((t: { description: string }) => t.description) ?? [];
    expect(descriptions).toContain('Merchant 1');
    expect(descriptions).toContain('Merchant 14');
  });

  it('a truncated chunk at the shrink floor fails loudly instead of silently dropping rows', async () => {
    // 30-line statement: the fallback split halves are ≤ 24 lines → at the
    // floor on their first truncation. Every transactions call truncates.
    const text = [
      'Statement of Account',
      'Date||Description||Amount',
      ...Array.from({ length: 28 }, (_, i) => `02/04/2025||Merchant ${i + 1}||${(i + 1) * 10}.00`),
    ].join('\n');
    mockFetch
      .mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      .mockResolvedValue(ollamaTruncated('{"transactions":[{"date"'));

    const result = await processStatement(text, { ...defaultOptions, statementType: 'bank' });

    expect(requestStages()).toEqual(['bank_summary', 'bank_transactions', 'bank_transactions', 'bank_transactions']);
    // Loud failure with a named truncation error — never a silent partial.
    expect(result.success).toBe(false);
    expect(result.errors.join(' ')).toContain('truncated');
  });
});

// ─── Chunker row budget (spec 2026-08-28) ─────────────────────────────────────

describe('processStatement — single-shot row budget', () => {
  it.each([true, false])('counts dated notes only outside table coverage (inside=%s)', async inside => {
    setTestContext({ contextLength: 32768, provider: 'ollama', modelId: 'llama3' });
    const notes = Array.from({ length: 200 }, (_, i) => '01/06/2025 offer ' + i);
    const lines = ['Date||Description||Amount'];
    const rows = Array.from({ length: 39 }, (_, i) => {
      if (i === 38 && inside) lines.push(...notes);
      lines.push('02/04/2025||Merchant ' + i + '||10.00');
      return { date: '2025-04-02', description: 'Merchant ' + i, amount: 10, type: 'debit', sourceLine: lines.length };
    });
    if (!inside) lines.push(...notes, '03/06/2025||New shop||15.00');
    const expected = inside ? rows : [...rows, { date: '2025-06-03', description: 'New shop',
      amount: 15, type: 'debit', sourceLine: lines.length }];
    const tables = [{ headerLineIndex: 0, dataRowLineIndexes: rows.map(row => row.sourceLine - 1), columns: [] }];
    mockFetch.mockResolvedValueOnce(ollamaJson(bankSummaryJson())).mockImplementation(async (_, init) => {
      const h = new Headers(init.headers);
      const start = Number(h.get('X-Source-Start-Line'));
      const end = Number(h.get('X-Source-End-Line'));
      return ollamaJson(transactionsJson(expected.filter(row => start <= row.sourceLine && row.sourceLine <= end)));
    });
    const result = await processStatement(lines.join('\n'), { ...defaultOptions, statementType: 'bank' }, tables);
    expect(result.success).toBe(true);
    expect(result.data?.transactions.map(t => t.sourceLine)).toEqual(expected.map(row => row.sourceLine));
    expect(result.data?.sourceMetadata?.extractionFailures).toEqual([]);
    const requests = requestStages().filter(stage => stage === 'bank_transactions');
    if (inside) expect(requests).toHaveLength(1);
    else expect(requests.length).toBeGreaterThan(1);
  });

  it('single-shots a prose-heavy statement whose transaction rows fit the window', async () => {
    // Reserve for 39 dated purchases among 200 lines of undated prose.
    setTestContext({ contextLength: 32768, provider: 'ollama', modelId: 'llama3' });
    const postings = Array.from({ length: 39 }, (_, i) => ({
      sourceLine: 4 + 2 * i, date: '2025-04-02', type: 'debit', amount: 10 * (i + 1),
      description: 'Merchant ' + (i + 1),
    }));
    mockFetch.mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(transactionsJson(postings)));
    const rows = Array.from({ length: 39 }, (_, i) => `02/04/2025||Merchant ${i + 1}||${(i + 1) * 10}.00`);
    const prose = Array.from({ length: 200 }, (_, i) => `Narration line ${i} with account summary context text.`);
    const lines: string[] = ['Statement of Account', ''];
    for (let i = 0; i < rows.length; i++) lines.push(prose[i], rows[i]);
    lines.push(...prose.slice(rows.length));

    const result = await processStatement(lines.join('\n'), { ...defaultOptions, statementType: 'bank' });

    expect(result.success).toBe(true);
    expect(requestStages()).toEqual(['bank_summary', 'bank_transactions']);
    expect(result.data?.transactions.map(row => row.sourceLine)).toEqual(postings.map(row => row.sourceLine));
  });
});

function requestStages() {
  return mockFetch.mock.calls.map(([, init]) => new Headers(init.headers).get('X-Extraction-Stage'));
}

describe('mandatory stages and model diagnostics', () => {
  const source = 'Transactions with rewards\n22/04/2025 TESTSHOP 50\nReward Points Earned 100';
  const row = { date: '2025-04-22', description: 'TESTSHOP', type: 'debit', sourceLine: 2, amount: 50 };

  it.each(['bank', 'credit_card'] as const)('stops after three failed %s summary replies', async statementType => {
    mockFetch.mockResolvedValue(ollamaJson('{'));
    const result = await processStatement(source, { ...defaultOptions, statementType });
    expect(result).toMatchObject({ success: false, data: null });
    expect(result.errors[0]).toContain('Summary extraction failed');
    expect(requestStages()).toEqual(Array(3).fill(statementType === 'bank' ? 'bank_summary' : 'cc_summary'));
  });

  it('never requests rewards after complete transaction failure', async () => {
    mockFetch.mockResolvedValueOnce(ollamaJson(ccSummaryJson())).mockResolvedValue(ollamaJson('{'));
    const result = await processStatement(source, { ...defaultOptions, statementType: 'credit_card' });
    expect(result).toMatchObject({ success: false, data: null });
    expect(result.errors[0]).toContain('Transaction extraction failed');
    expect(requestStages()).toEqual(['cc_summary', 'cc_transactions', 'cc_transactions', 'cc_transactions']);
  });

  it.each([{ diagnostics: 'note' }, { diagnostics: [{ success: false, startLine: 0, endLine: 2, errors: ['invented'] }] }])(
    'keeps the source checks for an empty bank summary and ignores model diagnostics %j', async ({ diagnostics }) => {
      mockFetch.mockResolvedValueOnce(ollamaJson('{}')).mockResolvedValueOnce(ollamaJson(JSON.stringify({
        transactions: [row], _debug: { diagnostics },
      })));
      const result = await processStatement(source, { ...defaultOptions, statementType: 'bank' });
      expect(result.success).toBe(true);
      expect(result.data?.transactions.map(t => t.amount)).toEqual([50]);
      expect(result.data?.verificationInputs?.kind).toBe('bank');
      expect(result.data?.sourceMetadata?.failedChunks).toBeUndefined();
      expect(result.data?.sourceMetadata?.extractionFailures).toEqual([]);
    });

  it('sends a fitting seven-line request if removing its first dated posting makes the estimate larger', async () => {
    setTestContext({ contextLength: 6750, provider: 'ollama', modelId: 'llama3' });
    mockFetch.mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(transactionsJson([{ ...row, sourceLine: 7 }])));
    const text = 'Statement\nPage\nDetails\nOpening\nAccount\nDate Debit Credit\n22/04/2025 TESTSHOP 50';
    const result = await processStatement(text, { ...defaultOptions, statementType: 'bank' });
    expect(result.success).toBe(true);
    expect(requestStages()).toEqual(['bank_summary', 'bank_transactions']);
    expect(fetchPrompt(1)).toContain('7||22/04/2025 TESTSHOP 50');
    expect(result.data?.transactions.map(t => t.sourceLine)).toEqual([7]);
  });

  it.each(['earlier table', 'posting'])('does not inject an echoed %s into a later request', async mode => {
    const lines = Array.from({ length: 300 }, (_, index) => 'continued ' + index);
    lines[0] = 'Date Debit Credit';
    lines[1] = lines[199] = '22/04/2025 TESTSHOP 50';
    const tables = [{ headerLineIndex: 0, dataRowLineIndexes: [1], columns: [] }];
    if (mode === 'earlier table') {
      lines[175] = 'Date Credit Debit';
      tables.push({ headerLineIndex: 175, dataRowLineIndexes: [199], columns: [] });
    }
    const tableHeader = mode === 'posting' ? '2||' + lines[1] : '1||' + lines[0];
    mockFetch.mockResolvedValueOnce(ollamaJson(bankSummaryJson()))
      .mockResolvedValueOnce(ollamaJson(JSON.stringify({ transactions: [row], tableHeader })))
      .mockResolvedValueOnce(ollamaJson(transactionsJson([{ ...row, sourceLine: 200 }])));
    const result = await processStatement(lines.join('\n'), { ...defaultOptions, statementType: 'bank' }, tables);
    expect(result.data?.transactions.map(t => t.sourceLine)).toEqual([2, 200]);
    expect(fetchPrompt(2).split('\n').filter(line => /^\d+\|\|/.test(line))[0]).toBe('176||' + lines[175]);
  });
});
