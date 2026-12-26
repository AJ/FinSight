import { useSettingsStore } from '@/lib/store/settingsStore';
import { runWithRetry } from '@/lib/parsers/retryEngine';
import { buildSummaryPrompt } from '@/lib/parsers/extractSummary';
import { validateBankSummary } from '@/lib/verification/validationEngine';
import { BANK_SUMMARY_SCHEMA, CC_SUMMARY_SCHEMA } from '@/lib/parsers/prompts';
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  estimateTokens, schemaOutputDemand,
  measureInputCharsPerToken,
  estimateRequestBudget,
  observeRequestUsage,
  tokenBudgetKey,
  transactionOutputDemand,
  type BudgetContext,
  type BudgetProfile,
} from '@/lib/llm/contextWindow';

describe('complete request input measurement', () => {
  it('includes every sent message and no invented joining separators', () => {
    const messages = [
      { role: 'system', content: 'a'.repeat(1000) },
      { role: 'user', content: 'b'.repeat(2000) },
      { role: 'assistant', content: 'prior response' },
      { role: 'user', content: 'retry feedback' },
    ];
    expect(measureInputCharsPerToken(messages, 1000)).toBe(3.028);
    expect(measureInputCharsPerToken(messages.slice(1), 1000)).toBe(2.028);
  });

  it('reproduces the captured full-request measurement independently of the cached model rate', () => {
    const messages = [{ role: 'system', content: 'x'.repeat(1858) }, { role: 'user', content: 'x'.repeat(17000) }];
    expect(measureInputCharsPerToken(messages, 5150)).toBeCloseTo(3.661747572815534, 12);
    expect(measureInputCharsPerToken(messages, 5150)).not.toBe(2.6175298804780875);
    // Only aggregate lengths are captured here; this does not recreate the PDF text.
  });

  it.each([0, -1, NaN, Infinity, -Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1])('rejects unusable provider input usage %s', tokens => {
    expect(measureInputCharsPerToken([{ role: 'user', content: 'data' }], tokens)).toBeNull();
  });

  it('rejects an empty request and preserves Unicode, whitespace and escaped content as sent', () => {
    expect(measureInputCharsPerToken([], 10)).toBeNull();
    expect(measureInputCharsPerToken([{ role: 'user', content: '' }], 10)).toBeNull();
    const content = 'नमस्ते ₹100\n"東京" \\ 👩‍💻';
    expect(measureInputCharsPerToken([{ role: 'user', content }], 10)).toBe(content.length / 10);
    expect(measureInputCharsPerToken([{ role: 'user', content: ' \n' }], 1)).toBe(2);
  });
});

describe('shared request budgets', () => {
  const identity = { provider: 'lmstudio' as const, baseUrl: 'http://localhost:1234', model: 'qwen', task: 'cc_transactions' };
  const context = (profile?: BudgetProfile): BudgetContext => ({ identity, profile });

  it('uses the tighter output limit even when context capacity is unknown', () => {
    const decision = estimateRequestBudget({ messages: [], output: { kind: 'fixed', tokens: 100 }, providerOutputLimit: 500, taskOutputCap: 2000 });
    expect(decision.status).toBe('capacity-unknown');
    expect(decision.maxOutputTokens).toBe(500);
    expect(estimateRequestBudget({ messages: [], output: { kind: 'fixed', tokens: 501 }, providerOutputLimit: 500 }).status).toBe('does-not-fit');
  });

  it('admits a complete request only when both input and expected output fit', () => {
    const request = { context: context({ inputs: [{ characters: 2000, tokens: 1000 }], outputs: [] }),
      messages: [{ role: 'system', content: 'x'.repeat(1000) }, { role: 'user', content: 'x'.repeat(1000) }],
      output: { kind: 'fixed' as const, tokens: 500 } };
    expect(estimateRequestBudget({ ...request, contextLimit: 1600 }).status).toBe('fits');
    expect(estimateRequestBudget({ ...request, contextLimit: 1599 }).status).toBe('does-not-fit');
    expect(estimateRequestBudget({ ...request, contextLimit: 5000, taskOutputCap: 499 }).status).toBe('does-not-fit');
  });

  it('rejects invalid numerical limits instead of dispatching an invalid cap', () => {
    for (const limit of [0, -1, NaN, Infinity, 0.5]) {
      expect(() => estimateRequestBudget({ messages: [], output: { kind: 'fixed', tokens: 1 }, contextLimit: limit })).toThrow(RangeError);
    }
  });

  it('learns completed validated records, never truncated or invalid answers', () => {
    const observation = { messages: [{ role: 'user', content: 'x'.repeat(2000) }],
      usage: { promptTokens: 1000, completionTokens: 3426 }, records: 19, sourceCharacters: 4000 };
    expect(observeRequestUsage({ ...observation, finished: false, usable: true }).outputs).toEqual([]);
    expect(observeRequestUsage({ ...observation, finished: true, usable: false }).outputs).toEqual([]);
    const profile = observeRequestUsage({ ...observation, finished: true, usable: true });
    expect(profile.outputs).toEqual([{ tokens: 3426, records: 19, sourceCharacters: 4000 }]);
    const output = { kind: 'records' as const, records: 37, sourceCharacters: 4000 / 19 * 37, recordCharacters: 1, envelopeCharacters: 1 };
    expect(estimateRequestBudget({ context: context(profile), messages: [], output }).outputReserve).toBeGreaterThan(6292);
    expect(estimateRequestBudget({ context: context(profile), messages: [], output: { ...output, sourceCharacters: output.sourceCharacters * 2 } }).outputReserve)
      .toBeGreaterThan(estimateRequestBudget({ context: context(profile), messages: [], output }).outputReserve);
  });

  it('retains conservative measurements within the same import after bounded history rolls over', () => {
    let profile: BudgetProfile = observeRequestUsage({ messages: [{ role: 'user', content: 'xx' }], usage: { promptTokens: 2, completionTokens: 500 }, finished: true, usable: true, records: 1, sourceCharacters: 10, sessionId: 'import-1' });
    for (let index = 0; index < 40; index++) profile = observeRequestUsage({ profile, messages: [{ role: 'user', content: 'xxxx' }], usage: { promptTokens: 1, completionTokens: 10 }, finished: true, usable: true, records: 1, sourceCharacters: 10, sessionId: 'import-1' });
    expect(profile.inputs).toHaveLength(32);
    expect(profile.outputs).toHaveLength(32);
    expect(estimateTokens('xxxx', { ...context(profile), sessionId: 'import-1' })).toBe(4);
    const output = { kind: 'records' as const, records: 1, sourceCharacters: 10, recordCharacters: 1, envelopeCharacters: 0 };
    expect(estimateRequestBudget({ context: { ...context(profile), sessionId: 'import-1' }, messages: [], output }).outputReserve).toBe(575);
    expect(estimateTokens('xxxx', { ...context(profile), sessionId: 'import-2' })).toBe(1);
  });

  it('isolates server, model, task, output contract and generation mode histories', () => {
    const original = tokenBudgetKey(identity);
    for (const changed of [{ baseUrl: 'http://localhost:4321' }, { model: 'other' }, { task: 'categorize' }, { contract: 'v2' }, { mode: '[0.7,null]' }]) {
      expect(tokenBudgetKey({ ...identity, ...changed })).not.toBe(original);
    }
    expect(tokenBudgetKey({ ...identity, baseUrl: identity.baseUrl + '/' })).toBe(original);
  });

  it('sizes Unicode and long source cells without treating their contents as financial column assignments', () => {
    const short = transactionOutputDemand('दिनांक||विवरण||₹100', 2);
    const long = transactionOutputDemand('日付||' + '説明'.repeat(1000) + '||₹100', 2);
    expect(estimateRequestBudget({ messages: [], output: long }).outputReserve).toBeGreaterThan(estimateRequestBudget({ messages: [], output: short }).outputReserve);
    const escaped = transactionOutputDemand('"'.repeat(100), 2);
    const plain = transactionOutputDemand('x'.repeat(100), 2);
    expect(estimateRequestBudget({ messages: [], output: escaped }).outputReserve).toBeGreaterThan(estimateRequestBudget({ messages: [], output: plain }).outputReserve);
  });
});

describe('historical measurements across statements', () => {
  const llmConfig = { provider: 'lmstudio' as const, baseUrl: 'http://localhost:1234', model: 'local' };
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useSettingsStore.setState({ tokenBudgetProfiles: {} });
  });

  it.each([['bank_summary', BANK_SUMMARY_SCHEMA], ['cc_summary', CC_SUMMARY_SCHEMA]] as const)(
    'keeps %s output independent of the statement length, including restored profiles', (task, schema) => {
      const profile = observeRequestUsage({ messages: [{ role: 'user', content: 'x'.repeat(7322) }],
        usage: { promptTokens: 1781, completionTokens: 131 }, records: 1, sourceCharacters: 230,
        finished: true, usable: true, sessionId: 'first' });
      for (const sessionId of ['first', 'second']) {
        const context = { identity: { ...llmConfig, task }, profile: JSON.parse(JSON.stringify(profile)), sessionId };
        const reserve = (size: number) => estimateRequestBudget({ context, messages: [{ role: 'user', content: 'x'.repeat(size) }], output: schemaOutputDemand(schema) }).outputReserve;
        expect(reserve(16229)).toBe(reserve(230));
        expect(reserve(230)).toBeGreaterThanOrEqual(131);
        expect(reserve(80)).toBe(reserve(16229));
        const request = { context, messages: [{ role: 'user', content: 'x'.repeat(23321) }], output: schemaOutputDemand(schema) };
        expect(estimateRequestBudget({ ...request, contextLimit: 16384 }).status).toBe('fits');
        expect(estimateRequestBudget({ ...request, contextLimit: 8192 }).status).toBe('does-not-fit');
      }
    });

  it('uses the larger validated total even when the later summary is shorter', () => {
    const output = schemaOutputDemand(BANK_SUMMARY_SCHEMA);
    const context = { identity: { ...llmConfig, task: 'bank_summary' },
      profile: { inputs: [], outputs: [{ tokens: 305, records: 1, sourceCharacters: 16229 },
        { tokens: 131, records: 1, sourceCharacters: 230 }] } };
    const result = estimateRequestBudget({ messages: [], context, output });
    expect(result.outputReserve).toBe(351);
  });

  it('never extrapolates an optimistic input rate from one short request or repeated short requests', () => {
    const estimate = (inputs: BudgetProfile['inputs']) => estimateRequestBudget({
      context: { identity: { ...llmConfig, task: 'bank_summary' }, profile: { inputs, outputs: [] } },
      messages: [{ role: 'user', content: 'x'.repeat(23321) }], output: schemaOutputDemand(BANK_SUMMARY_SCHEMA),
      contextLimit: 16384 });
    const short = { characters: 7322, tokens: 1781 };
    expect(estimate([short]).inputReserve).toBe(estimate([]).inputReserve);
    expect(estimate([short, short]).inputReserve).toBe(estimate([]).inputReserve);
    expect(estimate([{ characters: 23321, tokens: 12513 }]).inputReserve).toBeGreaterThanOrEqual(12513);
    const typical = { characters: 23321, tokens: 8500 };
    expect(estimate([typical, typical]).inputReserve).toBeLessThan(estimate([]).inputReserve);
  });

  it.each(['input', 'output'])('keeps validated data if the %s measurement cannot be saved', async failure => {
    useSettingsStore.setState({ tokenBudgetProfiles: {} });
    const summary = { accountNumber: '1234', accountHolderName: 'Test User', bankName: 'Test Bank', accountType: 'Savings',
      statementDate: '2025-07-31', statementPeriodStart: '2025-07-01', statementPeriodEnd: '2025-07-31',
      openingBalance: 50000, closingBalance: 49800, closingBalanceDate: '2025-07-31' };
    const send = vi.fn(async () => Response.json({ choices: [{ message: { content: JSON.stringify(summary) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1781, completion_tokens: 131 } }));
    vi.stubGlobal('fetch', send);
    const original = Storage.prototype.setItem;
    let rejected = 0;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, key, value) {
      if (key === 'settings-storage' && (value.includes('"outputs":[]') === (failure === 'input'))) {
        rejected++;
        throw new DOMException('Storage limit exceeded', 'QuotaExceededError');
      }
      original.call(this, key, value);
    });
    const text = 'Test Bank Savings 1234 Opening 50000 Debit 200 Closing 49800';
    const result = await runWithRetry(buildSummaryPrompt(text, 'bank'), text, validateBankSummary,
      { llmConfig, stage: 'bank_summary', maxRetries: 3, contextWindowTokens: 16384, responseSchema: BANK_SUMMARY_SCHEMA, schemaName: 'bank_summary' });
    expect(rejected).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(result.errors).toEqual([]);
    expect(result.data?.closingBalance).toBe(49800);
  });
});
