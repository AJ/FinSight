import { describe, it, expect, afterEach } from 'vitest';
import {
  createTransactionChunkPlan,
  splitTransactionChunk,
  mergeChunkTransactions,
  getMergeConflictFields,
  validateNumberedTransactions,
  getDroppedTransactionCount,
} from '@/lib/parsers/transactionChunking';
import { calculateMaxOutputTokens, estimateRequestBudget, transactionOutputDemand } from '@/lib/llm/contextWindow';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { EXTRACTION_SYSTEM_PROMPT } from '@/lib/llm/prompts';
import { buildTransactionsPrompt } from '@/lib/parsers/extractTransactions';
import { formatCreditCardTransactionInput } from '@/lib/parsers/lineNumbering';
import type { StatementTableInfo } from '@/lib/parsers/extraction/extractionTypes';
import type { ExtractedTransaction } from '@/types/extractedTransaction';
import { identifyStatementDateOrder } from '@/lib/parsers/dateParser';
import { createSequentialRowCounter, selectSequentialRequest, sequentialRange } from '@/lib/parsers/sequentialTransactionChunking';
import type { TransactionChunk } from '@/lib/parsers/transactionChunking';

const CHUNK_OVERLAP_LINE_COUNT = 5;

describe('sequential candidate', () => {
  it('counts dated starts outside geometry coverage and deduplicates geometry row indexes', () => {
    const lines = ['Date||Description', '15/07/2025||SHOP', 'memo dated 16/07/2025', '17/07/2025||SHOP',
      'Other table', '18/07/2025||OTHER SHOP', '19/07/2025||ANOTHER SHOP', 'Footer'];
    const count = createSequentialRowCounter(lines, [{ headerLineIndex: 0, dataRowLineIndexes: [1, 3, 3], columns: [] }]);
    expect(count(0, 7)).toBe(4);
    expect(count(4, 7)).toBe(2);
    expect(count(4, 4)).toBe(1);
  });

  it('keeps headroom, preserves numbered overlap and refuses a non-advancing split', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `${i + 1}||SHOP`);
    const prepare = (tokensPerLine: number) => (range: TransactionChunk) => ({
      budget: estimateRequestBudget({ contextLimit: 1000, messages: [{ role: 'user', content: range.text }],
        output: { kind: 'fixed', tokens: range.lineCount * tokensPerLine } }),
    });
    const first = selectSequentialRequest(lines, sequentialRange(lines, 0, 19, 0), prepare(100));
    expect(first?.range.endLine).toBe(7);
    const remaining = sequentialRange(lines, 3, 19, 1);
    const next = selectSequentialRequest(lines, remaining, prepare(100));
    expect(next?.range.text.split('\n').slice(0, 5)).toEqual(first?.range.text.split('\n').slice(-5));
    expect(selectSequentialRequest(lines, remaining, prepare(150))?.preferred).toBe(false);
    expect(selectSequentialRequest(lines, remaining, prepare(170))).toBeNull();
  });

  it('uses the largest admitted range only when the experimental fallback is enabled', () => {
    const lines = Array.from({ length: 20 }, () => 'x');
    const pending = sequentialRange(lines, 0, 19, 0);
    const prepare = (range: TransactionChunk) => ({
      budget: estimateRequestBudget({
        contextLimit: 1000,
        messages: [{ role: 'user', content: range.text }],
        output: { kind: 'fixed', tokens: range.lineCount > 14 ? 1000 : 920 },
      }),
    });
    expect(selectSequentialRequest(lines, pending, prepare)).toMatchObject({
      range: { endLine: 5 }, selection: 'minimum-progress',
    });
    const selected = selectSequentialRequest(lines, pending, prepare, Infinity, true);
    expect(selected).toMatchObject({
      range: { endLine: 13 }, selection: 'largest-fitting-fallback',
      request: { budget: { status: 'fits', outputReserve: 920 } },
    });
    const remainder = sequentialRange(lines, 14 - CHUNK_OVERLAP_LINE_COUNT, 19, 1);
    expect(remainder.startLine).toBe(9);
    expect(selectSequentialRequest(lines, pending, prepare, 910, true)).toMatchObject({
      range: { endLine: 5 }, selection: 'minimum-progress',
    });
  });

  it('continues looking for a preferred endpoint after a larger range fits without headroom', () => {
    const lines = Array.from({ length: 20 }, () => 'x');
    const pending = sequentialRange(lines, 0, 19, 0);
    const prepare = (range: TransactionChunk) => ({
      budget: estimateRequestBudget({
        contextLimit: 1000,
        messages: [{ role: 'user', content: range.text }],
        output: { kind: 'fixed', tokens: range.lineCount === 11 ? 800 : 920 },
      }),
    });
    expect(selectSequentialRequest(lines, pending, prepare, Infinity, true)).toMatchObject({
      range: { endLine: 10 }, selection: 'preferred',
    });
  });
});

it('recovery keeps five numbered lines in both children and retains a wrapped boundary purchase', () => {
  const lines = Array.from({ length: 77 }, (_, index) => `${index + 1}||`);
  lines[37] += '15/07/2025||SHOP';
  lines[38] += 'Continuation';
  lines[39] += '518.00';
  const parent = createTransactionChunkPlan(lines.join('\n')).chunks[0];
  const children = splitTransactionChunk(parent);
  expect(children?.map(({ startLine, endLine }) => [startLine, endLine])).toEqual([[0, 40], [36, 76]]);
  expect(children?.map(child => child.text.includes(lines.slice(37, 40).join('\n')))).toEqual([true, true]);
  expect(splitTransactionChunk(createTransactionChunkPlan(lines.slice(0, 24).join('\n')).chunks[0])).toBeNull();
});

describe('numbered candidate acceptance', () => {
  const row: ExtractedTransaction = { sourceLine: 105, date: '2025-07-27', description: 'SPACESHIP.COM* 8GVSOX',
    amount: 2693.29, type: 'debit', localCurrency: 'INR', originalCurrency: 'USD', originalAmount: 31.08,
    isInternationalTransaction: true, confidence: 0.5 };
  const eligible = new Set([101, 102, 103, 104, 105]);
  it('ignores the empty domestic original-charge placeholder but still reports billed changes', () => {
    const missing = { ...row, isInternationalTransaction: false, originalCurrency: undefined, originalAmount: undefined };
    const placeholder = { ...missing, originalCurrency: '', originalAmount: 0 };
    expect(getMergeConflictFields(missing, placeholder)).toEqual([]);
    expect(getMergeConflictFields(missing, { ...placeholder, amount: 518 })).toEqual(['amount']);
  });

  it('reports a currency-backed zero, a nonzero amount or an international-status disagreement', () => {
    const missing = { ...row, isInternationalTransaction: false, originalCurrency: undefined, originalAmount: undefined };
    expect(getMergeConflictFields(missing, { ...missing, originalCurrency: 'USD', originalAmount: 0 }))
      .toEqual(['originalCurrency', 'originalAmount']);
    expect(getMergeConflictFields(missing, { ...missing, originalAmount: 31.08 })).toEqual(['originalAmount']);
    expect(getMergeConflictFields(missing, { ...row, originalAmount: 0 }))
      .toEqual(['isInternationalTransaction', 'originalCurrency', 'originalAmount']);
  });
  it.each([undefined, 0, -1, 1.5, NaN, Infinity, 91, 106])('rejects invalid or unsupplied reference %s', sourceLine => {
    expect(validateNumberedTransactions([{ ...row, sourceLine }], eligible)[0]).toContain('sourceLine must identify');
  });
  it('rejects repeated references within one response even if values match', () => {
    expect(validateNumberedTransactions([row, { ...row }], eligible)[0]).toContain('occurs more than once');
  });
  it.each([
    { amount: 31.08 }, { date: '2025-07-26' }, { type: 'credit' as const }, { description: 'Different purchase' },
    { localCurrency: 'USD' }, { originalAmount: undefined }, { originalCurrency: undefined },
    { isInternationalTransaction: false }, { balance: 10 },
  ])('does not reject a valid reference based on a changed model reading: %j', change => {
    expect(validateNumberedTransactions([{ ...row, ...change, confidence: 1 }], eligible)).toEqual([]);
  });
  it('restores prior same-line collapse while preserving distinct source rows', () => {
    const same = { ...row, description: ' spaceship.com*   8GVSOX ', localCurrency: 'inr', confidence: 1 };
    expect(validateNumberedTransactions([same], eligible)).toEqual([]);
    const other = { ...row, sourceLine: 104 };
    expect(validateNumberedTransactions([other], eligible)).toEqual([]);
    const merged = mergeChunkTransactions([row, same, other], 'numbered');
    expect(merged.transactions).toEqual([same, other]);
    expect(merged.transactions[0]).toBe(same);
    expect(merged.duplicatesRemoved).toBe(1);
    expect(row.confidence).toBe(0.5);
  });
  it('still refuses unlinked rows but no longer throws on a model disagreement', () => {
    expect(() => mergeChunkTransactions([{ ...row, sourceLine: undefined }], 'numbered')).toThrow('valid sourceLine');
    const changed = { ...row, amount: 31.08, confidence: 1 };
    // Rollback behavior only: this does not establish that 31.08 is correct.
    expect(mergeChunkTransactions([row, changed], 'numbered').transactions).toEqual([changed]);
  });
});

function makeLines(count: number, lineContent = 'line'): string {
  return Array.from({ length: count }, (_, i) => `${lineContent} ${i}`).join('\n');
}

function makeTx(
  overrides: Partial<ExtractedTransaction> &
    Pick<ExtractedTransaction, 'date' | 'description' | 'amount' | 'type'>,
): ExtractedTransaction {
  return { ...overrides };
}

describe('createTransactionChunkPlan', () => {
  it.each(['bank', 'credit_card'] as const)('budgets the actual %s statement-wide date guidance', type => {
    const source = Array.from({ length: 120 }, (_, i) =>
      `${i === 119 ? '15/07/2025' : '04/07/2025'}||Merchant ${i} with a long description||100.00`).join('\n');
    const evidence = identifyStatementDateOrder(source);
    const input = type === 'credit_card' ? formatCreditCardTransactionInput(source) : source;
    const overhead = `${EXTRACTION_SYSTEM_PROMPT}\n\n${buildTransactionsPrompt('', type, null, evidence)}`;
    const legacyOverhead = `${EXTRACTION_SYSTEM_PROMPT}\n\n${buildTransactionsPrompt('', type)}`;
    expect(overhead.length).toBeGreaterThan(legacyOverhead.length);
    const plan = createTransactionChunkPlan(input, 16384, overhead, 120);
    expect(plan.chunkingUsed).toBe(true);
    for (const chunk of plan.chunks) {
      const prompt = buildTransactionsPrompt(chunk.text, type, null, evidence);
      expect(prompt).toContain('"15/07/2025" means 2025-07-15');
      expect(calculateMaxOutputTokens(16384, `${EXTRACTION_SYSTEM_PROMPT}\n\n${prompt}`)).toBeGreaterThan(0);
    }
  });
  it('budgets indexed CC cells and an injected indexed header before sending chunks', () => {
    const headers = [['Date', 'Description', 'Amount'], ['Date', '', 'Description', 'Amount']];
    const source = [headers[0].join('||'), ...Array.from({ length: 40 }, (_, i) =>
      `2025-09-12||Merchant ${i} with a longer description||14897.00`),
    headers[1].join('||'), ...Array.from({ length: 40 }, (_, i) =>
      `2025-09-12||EMI||Merchant ${i + 40} with a longer description||14897.00`) ].join('\n');
    const tables: StatementTableInfo[] = headers.map((header, index) => ({
      headerLineIndex: index * 41,
      dataRowLineIndexes: Array.from({ length: 40 }, (_, row) => index * 41 + row + 1),
      columns: header.map(headerText => ({ headerText, type: 'unknown' })),
    }));
    const input = formatCreditCardTransactionInput(source, tables);
    const overhead = `${EXTRACTION_SYSTEM_PROMPT}\n\n${buildTransactionsPrompt('', 'credit_card')}`;
    const plan = createTransactionChunkPlan(input, 16384, overhead, 80);
    expect(plan.chunkingUsed).toBe(true);
    expect(plan.normalizedTextLength).toBe(input.length);
    expect(input.length).toBeGreaterThan(source.length);
    const header = input.split('\n')[0];
    for (const chunk of plan.chunks) {
      const text = chunk.startLine === 0 ? chunk.text : header + '\n' + chunk.text;
      const request = `${EXTRACTION_SYSTEM_PROMPT}\n\n${buildTransactionsPrompt(text, 'credit_card')}`;
      expect(calculateMaxOutputTokens(16384, request)).toBeGreaterThan(0);
      // A section may contain only headings; every actual row must retain its
      // indexed cells. Source coverage is checked independently below.
      for (const line of chunk.text.split('\n').filter(line => line.includes('Merchant'))) expect(line).toContain('[');
    }
    const covered = new Set(plan.chunks.flatMap(chunk => Array.from({ length: chunk.lineCount }, (_, index) => chunk.startLine + index)));
    expect(covered.size).toBe(input.split('\n').length);
  });

  it('returns single-shot when below both thresholds', () => {
    const text = makeLines(10);
    const plan = createTransactionChunkPlan(text);

    expect(plan.chunkingUsed).toBe(false);
    expect(plan.chunkTriggerReason).toBe('single_shot');
    expect(plan.normalizedLineCount).toBe(10);
    expect(plan.chunks).toHaveLength(1);
    expect(plan.chunks[0].isFirst).toBe(true);
    expect(plan.chunks[0].isLast).toBe(true);
    expect(plan.chunks[0].overlapStartLine).toBeNull();
    expect(plan.chunks[0].text).toBe(text);
  });

  it('returns single-shot for empty string', () => {
    const plan = createTransactionChunkPlan('');

    expect(plan.chunkingUsed).toBe(false);
    expect(plan.normalizedLineCount).toBe(1);
    expect(plan.normalizedTextLength).toBe(0);
  });

  it('triggers on char threshold only', () => {
    const charLine = 'a'.repeat(130);
    const text = Array.from({ length: 100 }, (_, i) => `${charLine}${i}`).join('\n');

    const plan = createTransactionChunkPlan(text);

    expect(plan.chunkingUsed).toBe(true);
    expect(plan.chunkTriggerReason).toBe('char_threshold');
    expect(plan.normalizedTextLength).toBeGreaterThan(12000);
    expect(plan.normalizedLineCount).toBeLessThanOrEqual(250);
  });

  it('triggers on line threshold only', () => {
    const text = makeLines(260, 'x');

    const plan = createTransactionChunkPlan(text);

    expect(plan.chunkingUsed).toBe(true);
    expect(plan.chunkTriggerReason).toBe('line_threshold');
    expect(plan.normalizedLineCount).toBeGreaterThan(250);
    expect(plan.normalizedTextLength).toBeLessThanOrEqual(12000);
  });

  it('triggers on both thresholds', () => {
    const text = makeLines(260, 'b'.repeat(55));

    const plan = createTransactionChunkPlan(text);

    expect(plan.chunkingUsed).toBe(true);
    expect(plan.chunkTriggerReason).toBe('char_and_line_threshold');
  });

  it('creates correct chunk boundaries for 300 lines', () => {
    const text = makeLines(300);
    const plan = createTransactionChunkPlan(text);

    expect(plan.chunks).toHaveLength(2);
    expect(plan.chunks[0].startLine).toBe(0);
    expect(plan.chunks[0].endLine).toBe(179);
    expect(plan.chunks[1].startLine).toBe(175);
    expect(plan.chunks[1].endLine).toBe(299);
  });

  it('sets isFirst/isLast flags correctly', () => {
    const text = makeLines(400);
    const plan = createTransactionChunkPlan(text);

    expect(plan.chunks).toHaveLength(3);
    expect(plan.chunks[0].isFirst).toBe(true);
    expect(plan.chunks[0].isLast).toBe(false);
    expect(plan.chunks[1].isFirst).toBe(false);
    expect(plan.chunks[1].isLast).toBe(false);
    expect(plan.chunks[2].isFirst).toBe(false);
    expect(plan.chunks[2].isLast).toBe(true);
  });

  it('sets overlapStartLine null for first chunk, startLine for rest', () => {
    const text = makeLines(400);
    const plan = createTransactionChunkPlan(text);

    expect(plan.chunks[0].overlapStartLine).toBeNull();
    for (let i = 1; i < plan.chunks.length; i++) {
      expect(plan.chunks[i].overlapStartLine).toBe(plan.chunks[i].startLine);
    }
  });

  it('consecutive chunks overlap by five lines', () => {
    const text = makeLines(400);
    const plan = createTransactionChunkPlan(text);

    for (let i = 0; i < plan.chunks.length - 1; i++) {
      const tail = plan.chunks[i].text.split('\n').slice(-CHUNK_OVERLAP_LINE_COUNT);
      const head = plan.chunks[i + 1].text.split('\n').slice(0, CHUNK_OVERLAP_LINE_COUNT);
      expect(tail).toEqual(head);
    }
  });

  it('totalChunks is consistent across all chunks', () => {
    const text = makeLines(400);
    const plan = createTransactionChunkPlan(text);

    for (const chunk of plan.chunks) {
      expect(chunk.totalChunks).toBe(plan.chunks.length);
    }
  });

  it('covers entire input end-to-end', () => {
    const text = makeLines(300);
    const plan = createTransactionChunkPlan(text);

    expect(plan.chunks[0].startLine).toBe(0);
    expect(plan.chunks[plan.chunks.length - 1].endLine).toBe(plan.normalizedLineCount - 1);
  });

  it('does NOT chunk text at exactly the char threshold (12000)', () => {
    // Code uses > not >=, so exactly 12000 chars is single_shot
    const text = 'a'.repeat(12000);
    const plan = createTransactionChunkPlan(text);

    expect(plan.chunkingUsed).toBe(false);
    expect(plan.chunkTriggerReason).toBe('single_shot');
  });

  it('does NOT chunk text at exactly the line threshold (250)', () => {
    // 250 lines means normalizedLineCount = 250, which is NOT > 250
    const text = makeLines(250);
    const plan = createTransactionChunkPlan(text);

    expect(plan.chunkingUsed).toBe(false);
    expect(plan.chunkTriggerReason).toBe('single_shot');
  });

  it('chunks text at 12001 chars', () => {
    const text = 'a'.repeat(12001);
    const plan = createTransactionChunkPlan(text);

    expect(plan.chunkingUsed).toBe(true);
  });

  it('chunks text at 251 lines', () => {
    const text = makeLines(251);
    const plan = createTransactionChunkPlan(text);

    expect(plan.chunkingUsed).toBe(true);
  });

  it('produces minimal second chunk for 181 lines with char threshold', () => {
    // 181 lines with long-enough lines to exceed 12000 chars triggers chunking
    // 180 lines = exactly 1 chunk. 181 lines = 2 chunks:
    // chunk 0: [0..179], chunk 1: [175..180] (five shared lines and one new line)
    const text = makeLines(181, 'x'.repeat(80)); // 181 * ~85 chars = ~15385 > 12000
    const plan = createTransactionChunkPlan(text);

    expect(plan.chunkingUsed).toBe(true);
    expect(plan.chunks).toHaveLength(2);
    expect(plan.chunks[0].startLine).toBe(0);
    expect(plan.chunks[0].endLine).toBe(179);
    expect(plan.chunks[1].startLine).toBe(175);
    expect(plan.chunks[1].endLine).toBe(180);
    expect(plan.chunks[1].lineCount).toBe(6);
  });

  it('assigns correct index values to each chunk', () => {
    const text = makeLines(400);
    const plan = createTransactionChunkPlan(text);

    plan.chunks.forEach((chunk, i) => {
      expect(chunk.index).toBe(i);
    });
    expect(plan.chunks[plan.chunks.length - 1].index).toBe(plan.chunks.length - 1);
  });

  it('handles text with trailing newlines', () => {
    // Trailing \n creates an empty final element from split('\n')
    const text = makeLines(300) + '\n\n';
    const plan = createTransactionChunkPlan(text);

    // 300 lines + 2 empty trailing = 302 lines, still triggers line_threshold
    expect(plan.normalizedLineCount).toBe(302);
    expect(plan.chunkingUsed).toBe(true);
    // Last chunk's endLine should cover all lines including trailing empties
    expect(plan.chunks[plan.chunks.length - 1].endLine).toBe(plan.normalizedLineCount - 1);
  });

  it('handles very long single line exceeding char threshold', () => {
    // One massive line with no newlines, exceeding 12000 chars
    const text = 'x'.repeat(15000);
    const plan = createTransactionChunkPlan(text);

    expect(plan.chunkingUsed).toBe(true);
    expect(plan.chunkTriggerReason).toBe('char_threshold');
    expect(plan.normalizedLineCount).toBe(1);
    // Single line but char-threshold triggered: produces 1 chunk containing the whole text
    expect(plan.chunks).toHaveLength(1);
    expect(plan.chunks[0].text).toBe(text);
  });

  describe('guard-aligned (contextWindowTokens + overhead) sizing', () => {
    // Mirror how pipeline.ts builds the fixed overhead the guard sees: the system prompt plus
    // the transactions template with {RAW_TEXT} removed and {BANK_CONTEXT} resolved.
    const overhead = (type: 'credit_card' | 'bank') =>
      `${EXTRACTION_SYSTEM_PROMPT}\n\n${buildTransactionsPrompt('', type, null)}`;

    // The guard the retry engine runs on each chunk. A chunk passes iff this is non-zero.
    const guardBudget = (chunkText: string, type: 'credit_card' | 'bank', ctx: number) =>
      calculateMaxOutputTokens(ctx, `${EXTRACTION_SYSTEM_PROMPT}\n\n${buildTransactionsPrompt(chunkText, type, null)}`);

    it('falls back to static thresholds when contextWindowTokens undefined', () => {
      const text = makeLines(260);
      const plan = createTransactionChunkPlan(text);

      expect(plan.chunkingUsed).toBe(true);
      expect(plan.chunkTriggerReason).toBe('line_threshold');
      expect(plan.contextWindowTokens).toBeUndefined();
    });

    it('stays single-shot when text fits the guard budget', () => {
      // 128K context: huge budget, text is tiny.
      const text = makeLines(50);
      const plan = createTransactionChunkPlan(text, 128000, overhead('credit_card'));

      expect(plan.chunkingUsed).toBe(false);
      expect(plan.chunkTriggerReason).toBe('single_shot');
      expect(plan.contextWindowTokens).toBe(128000);
    });

    it('every chunk passes the overflow guard, across context windows and pass types', () => {
      // Long-lined, char-heavy text — the shape that broke under line-based sizing. avg ~126
      // chars/line is realistic for CC statements (date + merchant + city + amount + currency).
      const longLine =
        '2026-03-15 AMAZON SELLER SERVICES BANGALORE INR 2,499.00 DR Shopping ##'.padEnd(126, '.');
      const text = Array.from({ length: 600 }, () => longLine).join('\n');

      // This 8K credit-card request can fit the prompt but cannot carry five
      // shared lines and still advance. Report that separately from a valid plan.
      expect(createTransactionChunkPlan(text, 8192, overhead('credit_card')).overlapBudgetInsufficient).toBe(true);
      for (const ctx of [16384, 32768]) {
        for (const type of ['credit_card', 'bank'] as const) {
          const plan = createTransactionChunkPlan(text, ctx, overhead(type));
          // Sanity: text this large must trigger chunking for any finite window.
          expect(plan.chunkingUsed, `ctx=${ctx} type=${type}`).toBe(true);
          expect(plan.chunks.length, `ctx=${ctx} type=${type}`).toBeGreaterThan(1);
          // The invariant: no chunk the plan emits may overflow the guard.
          for (const chunk of plan.chunks) {
            expect(guardBudget(chunk.text, type, ctx), `ctx=${ctx} type=${type} chunk=${chunk.index}`).not.toBe(0);
          }
        }
      }
    });

    it('rejects empty input when either production prompt alone exceeds a tiny model window', () => {
      // Both prompts have grown. A historical assumption that Bank fits in 4096
      // is not a contract; splitting cannot make either template fit 512 tokens.
      for (const type of ['credit_card', 'bank'] as const) {
        expect(guardBudget('', type, 512)).toBe(0);
        const plan = createTransactionChunkPlan('x'.repeat(600), 512, overhead(type));
        expect(plan.chunkingUsed).toBe(false);
        expect(plan.chunks.map(chunk => chunk.text)).toEqual(['x'.repeat(600)]);
      }
    });

    it('regression: CC pass at 16K that previously hard-failed now chunks and passes the guard', () => {
      // The exact failure mode: 200 lines × ~126 chars = ~25.2K chars. Under the old line-based
      // chunker this produced ONE chunk (target 428 lines > 200) of 25.2K chars, which the guard
      // rejected with "Input text exceeds the model's context window (16384 tokens)". The guard
      // budget for CC is lower than bank (the template is ~4K tokens vs ~2.2K), so CC is the
      // harder case — exercising it directly is the meaningful regression guard.
      const longLine =
        '2026-03-15 AMAZON SELLER SERVICES BANGALORE INR 2,499.00 DR Shopping ##'.padEnd(126, '.');
      const text = Array.from({ length: 200 }, () => longLine).join('\n');

      const plan = createTransactionChunkPlan(text, 16384, overhead('credit_card'));

      expect(plan.chunkingUsed).toBe(true);
      expect(plan.chunks.length).toBeGreaterThan(1); // no longer one giant chunk
      for (const chunk of plan.chunks) {
        expect(guardBudget(chunk.text, 'credit_card', 16384)).not.toBe(0);
      }
    });

    it('CC overhead is larger than bank, so CC gets a tighter chunk budget', () => {
      // Documents WHY the regression hit CC and not bank on the same input: the CC transactions
      // template (~4K tokens) is substantially bigger than bank (~2.2K), so for identical text
      // the CC plan fits fewer chars per chunk. Same text, identical ctx, CC chunks more.
      const longLine =
        '2026-03-15 AMAZON SELLER SERVICES BANGALORE INR 2,499.00 DR Shopping ##'.padEnd(126, '.');
      const text = Array.from({ length: 400 }, () => longLine).join('\n');
      const cc = createTransactionChunkPlan(text, 16384, overhead('credit_card'));
      const bank = createTransactionChunkPlan(text, 16384, overhead('bank'));
      expect(cc.chunks.length).toBeGreaterThan(bank.chunks.length);
    });
  });
});

describe('mergeChunkTransactions', () => {
  it('returns empty for empty input', () => {
    const result = mergeChunkTransactions([]);
    expect(result.transactions).toEqual([]);
    expect(result.duplicatesRemoved).toBe(0);
  });

  it('preserves all unique transactions', () => {
    const txns = [
      makeTx({ date: '2024-01-01', description: 'Grocery', amount: 50, type: 'debit' }),
      makeTx({ date: '2024-01-02', description: 'Salary', amount: 3000, type: 'credit' }),
    ];

    const result = mergeChunkTransactions(txns);

    expect(result.transactions).toHaveLength(2);
    expect(result.duplicatesRemoved).toBe(0);
  });

  it('deduplicates identical transactions keeping higher confidence', () => {
    const txA = makeTx({ date: '2024-01-15', description: 'Amazon', amount: 99.99, type: 'debit', confidence: 0.7 });
    const txB = makeTx({ date: '2024-01-15', description: 'Amazon', amount: 99.99, type: 'debit', confidence: 0.95 });

    const result = mergeChunkTransactions([txA, txB]);

    expect(result.transactions).toHaveLength(1);
    expect(result.duplicatesRemoved).toBe(1);
    expect(result.transactions[0].confidence).toBe(0.95);
  });

  it('keeps existing when confidences are equal', () => {
    const txA = makeTx({ date: '2024-01-15', description: 'Amazon', amount: 99.99, type: 'debit', confidence: 0.8, balance: 100 });
    const txB = makeTx({ date: '2024-01-15', description: 'Amazon', amount: 99.99, type: 'debit', confidence: 0.8, balance: 200 });

    const result = mergeChunkTransactions([txA, txB]);

    expect(result.transactions).toHaveLength(1);
    expect(result.transactions[0].balance).toBe(100);
  });

  it('treats missing confidence as -1', () => {
    const txA = makeTx({ date: '2024-01-15', description: 'Amazon', amount: 99.99, type: 'debit' });
    const txB = makeTx({ date: '2024-01-15', description: 'Amazon', amount: 99.99, type: 'debit', confidence: 0.5 });

    const result = mergeChunkTransactions([txA, txB]);

    expect(result.transactions[0].confidence).toBe(0.5);
  });

  it('treats different dates as distinct', () => {
    const txns = [
      makeTx({ date: '2024-01-15', description: 'Coffee', amount: 5, type: 'debit' }),
      makeTx({ date: '2024-01-16', description: 'Coffee', amount: 5, type: 'debit' }),
    ];

    expect(mergeChunkTransactions(txns).transactions).toHaveLength(2);
  });

  it('keeps both transactions when only the amount differs (distinct same-day transactions)', () => {
    // Two genuinely distinct transactions: same date/type/description, different amount. The old
    // pass-2 conflict resolution merged these into one (data loss). Exact-signature dedup treats
    // different amounts as distinct and keeps both.
    const txLow = makeTx({ date: '2024-01-15', description: 'Amazon', amount: 50, type: 'debit', confidence: 0.7 });
    const txHigh = makeTx({ date: '2024-01-15', description: 'Amazon', amount: 75, type: 'debit', confidence: 0.95 });

    const result = mergeChunkTransactions([txLow, txHigh]);

    expect(result.transactions).toHaveLength(2);
    expect(result.duplicatesRemoved).toBe(0);
  });

  it('normalizes description whitespace and case', () => {
    const txA = makeTx({ date: '2024-01-15', description: 'AMAZON   MARKETPLACE', amount: 99.99, type: 'debit' });
    const txB = makeTx({ date: '2024-01-15', description: 'amazon marketplace', amount: 99.99, type: 'debit' });

    expect(mergeChunkTransactions([txA, txB]).duplicatesRemoved).toBe(1);
  });

  it('counts multiple duplicates correctly', () => {
    const base = { date: '2024-01-15', description: 'Amazon', amount: 99.99, type: 'debit' as const };
    const txns = [
      makeTx({ ...base, confidence: 0.5 }),
      makeTx({ ...base, confidence: 0.6 }),
      makeTx({ ...base, confidence: 0.7 }),
      makeTx({ ...base, confidence: 0.95 }),
    ];

    const result = mergeChunkTransactions(txns);

    expect(result.transactions).toHaveLength(1);
    expect(result.duplicatesRemoved).toBe(3);
    expect(result.transactions[0].confidence).toBe(0.95);
  });

  it('treats different originalCurrency as distinct', () => {
    const txA = makeTx({ date: '2024-01-15', description: 'Hotel', amount: 150, type: 'debit', originalCurrency: 'EUR', originalAmount: 140 });
    const txB = makeTx({ date: '2024-01-15', description: 'Hotel', amount: 150, type: 'debit', originalCurrency: 'GBP', originalAmount: 140 });

    expect(mergeChunkTransactions([txA, txB]).transactions).toHaveLength(2);
  });

  it('keeps both when amounts differ even with the same explicit originalCurrency', () => {
    const txA = makeTx({ date: '2024-01-15', description: 'Hotel Paris', amount: 150, type: 'debit', originalCurrency: 'USD', originalAmount: 180, confidence: 0.6 });
    const txB = makeTx({ date: '2024-01-15', description: 'Hotel Paris', amount: 175, type: 'debit', originalCurrency: 'USD', originalAmount: 210, confidence: 0.9 });

    const result = mergeChunkTransactions([txA, txB]);
    expect(result.transactions).toHaveLength(2);
    expect(result.duplicatesRemoved).toBe(0);
  });

  it('keeps both when exact signatures differ only on originalAmount (0 vs missing)', () => {
    // Exact signatures differ (originalAmount: '0' vs ''), so exact-signature dedup does NOT
    // collapse them. They survive as two rows; the verification layer (deduplicateTransactions)
    // then flags them as a potential duplicate because amount/date/description match — covered in
    // mergeEngine.spec.ts. Chunk merge itself keeps both.
    const txA = makeTx({ date: '2024-01-15', description: 'Hotel', amount: 150, type: 'debit', originalAmount: 0, confidence: 0.7 });
    const txB = makeTx({ date: '2024-01-15', description: 'Hotel', amount: 150, type: 'debit', confidence: 0.9 });

    const result = mergeChunkTransactions([txA, txB]);
    expect(result.transactions).toHaveLength(2);
    expect(result.duplicatesRemoved).toBe(0);
  });

  it('deduplicates transactions with same originalAmount', () => {
    const txA = makeTx({ date: '2024-01-15', description: 'Hotel', amount: 150, type: 'debit', originalAmount: 140 });
    const txB = makeTx({ date: '2024-01-15', description: 'Hotel', amount: 150, type: 'debit', originalAmount: 140, confidence: 0.9 });

    const result = mergeChunkTransactions([txA, txB]);
    expect(result.transactions).toHaveLength(1);
    expect(result.duplicatesRemoved).toBe(1);
    expect(result.transactions[0].confidence).toBe(0.9);
  });

  it('normalizes tabs in descriptions', () => {
    const txA = makeTx({ date: '2024-01-15', description: 'AMAZON\t\tMARKETPLACE', amount: 99.99, type: 'debit' });
    const txB = makeTx({ date: '2024-01-15', description: 'amazon marketplace', amount: 99.99, type: 'debit' });

    expect(mergeChunkTransactions([txA, txB]).duplicatesRemoved).toBe(1);
  });

  it('normalizes non-breaking spaces in descriptions', () => {
    const txA = makeTx({ date: '2024-01-15', description: 'AMAZON  MARKETPLACE', amount: 99.99, type: 'debit' });
    const txB = makeTx({ date: '2024-01-15', description: 'amazon marketplace', amount: 99.99, type: 'debit' });

    expect(mergeChunkTransactions([txA, txB]).duplicatesRemoved).toBe(1);
  });

  it('handles transactions with amount 0', () => {
    const txA = makeTx({ date: '2024-01-15', description: 'Zero Txn', amount: 0, type: 'debit' });
    const txB = makeTx({ date: '2024-01-15', description: 'Zero Txn', amount: 0, type: 'debit', confidence: 0.8 });

    const result = mergeChunkTransactions([txA, txB]);
    expect(result.transactions).toHaveLength(1);
    expect(result.duplicatesRemoved).toBe(1);
  });

  it('handles transactions with undefined optional fields for signature matching', () => {
    // Exercises the ?? '' and !== undefined branches in buildTransactionSignature
    // and buildConflictKey by omitting optional fields
    const txMinimal: ExtractedTransaction = {
      date: '2024-01-15',
      description: 'Test',
      amount: 50,
      type: 'debit',
    };
    // Second transaction with same core fields, one with confidence and one without
    const txWithConf: ExtractedTransaction = {
      date: '2024-01-15',
      description: 'Test',
      amount: 50,
      type: 'debit',
      confidence: 0.9,
    };

    const result = mergeChunkTransactions([txMinimal, txWithConf]);
    expect(result.transactions).toHaveLength(1);
    expect(result.duplicatesRemoved).toBe(1);
    expect(result.transactions[0].confidence).toBe(0.9);
  });

  it('handles transactions with undefined date and type fields', () => {
    // Exercises the ?? '' branches for date and type in buildTransactionSignature
    const txA = {
      date: undefined,
      description: 'No Date',
      amount: 100,
      type: undefined,
    } as unknown as ExtractedTransaction;
    const txB = {
      date: undefined,
      description: 'No Date',
      amount: 100,
      type: undefined,
      confidence: 0.8,
    } as unknown as ExtractedTransaction;

    const result = mergeChunkTransactions([txA, txB]);
    expect(result.transactions).toHaveLength(1);
    expect(result.duplicatesRemoved).toBe(1);
  });

  it('handles transactions with undefined description', () => {
    // Exercises normalizeDescription with undefined input
    const txA = {
      date: '2024-01-15',
      description: undefined,
      amount: 50,
      type: 'debit',
    } as unknown as ExtractedTransaction;
    const txB = {
      date: '2024-01-15',
      description: undefined,
      amount: 50,
      type: 'debit',
      confidence: 0.9,
    } as unknown as ExtractedTransaction;

    const result = mergeChunkTransactions([txA, txB]);
    expect(result.transactions).toHaveLength(1);
    expect(result.duplicatesRemoved).toBe(1);
  });

  it('preserves insertion order for unique transactions', () => {
    const txns = [
      makeTx({ date: '2024-01-01', description: 'First', amount: 10, type: 'debit' }),
      makeTx({ date: '2024-01-02', description: 'Second', amount: 20, type: 'debit' }),
      makeTx({ date: '2024-01-03', description: 'Third', amount: 30, type: 'debit' }),
    ];

    const result = mergeChunkTransactions(txns);
    const descs = result.transactions.map(t => t.description);
    expect(descs).toEqual(['First', 'Second', 'Third']);
  });
});

describe('getDroppedTransactionCount', () => {
  it('returns array length', () => {
    expect(getDroppedTransactionCount({ droppedTransactions: [{}, {}] })).toBe(2);
  });

  it('returns 0 for empty array', () => {
    expect(getDroppedTransactionCount({ droppedTransactions: [] })).toBe(0);
  });

  it('returns 0 for null field', () => {
    expect(getDroppedTransactionCount({ droppedTransactions: null })).toBe(0);
  });

  it('returns 0 for missing field', () => {
    expect(getDroppedTransactionCount({})).toBe(0);
  });

  it('returns 0 for null input', () => {
    expect(getDroppedTransactionCount(null)).toBe(0);
  });

  it('returns 0 for non-array truthy value', () => {
    expect(getDroppedTransactionCount({ droppedTransactions: 'oops' })).toBe(0);
  });
});

describe('createTransactionChunkPlan output budget', () => {
  afterEach(() => {
    useSettingsStore.setState({
      llmModel: null,
    });
  });

  it('reserves output room for each planned transaction range', () => {
    useSettingsStore.setState({
      llmProvider: 'ollama',
      llmModel: 'qwen3-4b',
    });
    // Many lines, each short, so chunking actually splits.
    const lines = Array.from({ length: 2000 }, (_, i) => `01 MAR MERCHANT ${i} 100.00 DR`);
    const text = lines.join('\n');
    // A CC-style overhead large enough that chunking engages.
    const overhead = 'X'.repeat(16000);
    const plan = createTransactionChunkPlan(text, 16384, overhead);
    expect(plan.chunkingUsed).toBe(true);
    expect(plan.chunks.length).toBeGreaterThan(1);
    for (const chunk of plan.chunks) {
      const decision = estimateRequestBudget({ contextLimit: 16384,
        messages: [{ role: 'user', content: overhead + chunk.text }],
        output: transactionOutputDemand(chunk.text, chunk.lineCount) });
      expect(decision.status).toBe('fits');
      expect(decision.outputReserve).toBeGreaterThan(5 * chunk.lineCount);
      expect(decision.inputReserve + decision.outputReserve).toBeLessThanOrEqual(16384);
    }
  });

  it('keeps large statements in manageable ranges without prior measurements', () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `01 MAR MERCHANT ${i} 100.00 DR`);
    const text = lines.join('\n');
    const overhead = 'X'.repeat(16000);
    const plan = createTransactionChunkPlan(text, 16384, overhead);
    expect(plan.chunkingUsed).toBe(true);
    const maxLinesPerChunk = Math.max(...plan.chunks.map(c => c.lineCount));
    expect(maxLinesPerChunk).toBeLessThan(200);
  });

  it('uses compatible record measurements rather than legacy global probe values', () => {
    useSettingsStore.setState({
      llmProvider: 'ollama',
      llmModel: 'qwen3-4b',
    });
    const rows = Array.from({ length: 39 }, (_, i) => `01 MAR MERCHANT ${i} 100.00 DR`);
    const prose = Array.from({ length: 201 }, (_, i) => `narration line ${i} with summary context text`);
    const text = ['header line', ...rows, ...prose].join('\n');
    // Only the 39 dated purchases produce records. Header and narration
    // still consume input space. Compare with the cold estimate below.
    const overhead = 'X'.repeat(16000);
    const plan = createTransactionChunkPlan(text, 16384, overhead, 39, (source) => estimateRequestBudget({
      contextLimit: 16384,
      context: { identity: { provider: 'ollama', baseUrl: 'http://localhost:11434', model: 'qwen3-4b', task: 'bank_transactions' },
        profile: { inputs: [{ characters: 2300, tokens: 1000 }], outputs: [{ tokens: 50, records: 1, sourceCharacters: 1000 }] } },
      messages: [{ role: 'system', content: overhead }, { role: 'user', content: source }],
      output: transactionOutputDemand(source, source.split('\n').filter(line => line.includes('MERCHANT')).length),
    }));
    expect(plan.chunkingUsed).toBe(false);
    expect(plan.chunkTriggerReason).toBe('single_shot');
    expect(estimateRequestBudget({ contextLimit: 16384, messages: [{ role: 'user', content: overhead + text }],
      output: transactionOutputDemand(text, 39) }).status).toBe('does-not-fit');
  });

  it('still chunks when even the row budget overflows', () => {
    useSettingsStore.setState({
      llmProvider: 'ollama',
      llmModel: 'qwen3-4b',
    });
    const plan = createTransactionChunkPlan(makeLines(241), 16384, 'X'.repeat(16000), 300);
    expect(plan.chunkingUsed).toBe(true);
    expect(plan.chunks.length).toBeGreaterThan(1);
  });

  it('undefined row count keeps the per-line reserve (behavior unchanged)', () => {
    useSettingsStore.setState({
      llmProvider: 'ollama',
      llmModel: 'qwen3-4b',
    });
    const rows = Array.from({ length: 39 }, (_, i) => `01 MAR MERCHANT ${i} 100.00 DR`);
    const prose = Array.from({ length: 201 }, (_, i) => `narration line ${i} with summary context text`);
    const text = ['header line', ...rows, ...prose].join('\n');
    const plan = createTransactionChunkPlan(text, 16384, 'X'.repeat(16000));
    expect(plan.chunkingUsed).toBe(true); // per-line reserve chunks it
  });
});

// ─── Row identity: sourceLine collapse + header reserve ─────────────────────

describe('mergeChunkTransactions — sourceLine collapse', () => {
  it('collapses two reads of the same sourceLine even when fields disagree', () => {
    const a = makeTx({ date: '2024-01-15', description: 'AMAZON', amount: 99.99, type: 'debit', originalCurrency: 'USD', originalAmount: 99.99, confidence: 0.9, sourceLine: 40 });
    const b = makeTx({ date: '2024-01-15', description: 'AMAZON', amount: 99.99, type: 'credit', originalCurrency: 'INR', originalAmount: 8300, confidence: 0.6, sourceLine: 40 });
    const merged = mergeChunkTransactions([a, b]);
    expect(merged.transactions).toHaveLength(1);
    expect(merged.duplicatesRemoved).toBe(1);
    expect(merged.transactions[0].confidence).toBe(0.9); // higher-confidence read kept
    expect(merged.transactions[0].type).toBe('debit');
  });

  it('keeps both rows when identical fields carry different sourceLines (distinct rows)', () => {
    const a = makeTx({ date: '2024-01-15', description: 'COFFEE', amount: 5, type: 'debit', confidence: 0.9, sourceLine: 10 });
    const b = makeTx({ date: '2024-01-15', description: 'COFFEE', amount: 5, type: 'debit', confidence: 0.8, sourceLine: 11 });
    const merged = mergeChunkTransactions([a, b]);
    expect(merged.transactions).toHaveLength(2);
    expect(merged.duplicatesRemoved).toBe(0);
  });

  it('falls back to signature dedup for rows without a sourceLine', () => {
    const a = makeTx({ date: '2024-01-15', description: 'AMAZON', amount: 99.99, type: 'debit', confidence: 0.9 });
    const b = makeTx({ date: '2024-01-15', description: 'AMAZON', amount: 99.99, type: 'debit', confidence: 0.7 });
    const merged = mergeChunkTransactions([a, b]);
    expect(merged.transactions).toHaveLength(1);
    expect(merged.duplicatesRemoved).toBe(1);
  });

  it('does not signature-dedup a numbered row against a numberless row', () => {
    const a = makeTx({ date: '2024-01-15', description: 'AMAZON', amount: 99.99, type: 'debit', confidence: 0.9, sourceLine: 40 });
    const b = makeTx({ date: '2024-01-15', description: 'AMAZON', amount: 99.99, type: 'debit', confidence: 0.7 });
    const merged = mergeChunkTransactions([a, b]);
    expect(merged.transactions).toHaveLength(2);
  });

  it('ignores a non-finite sourceLine (treats the row as numberless)', () => {
    const a = makeTx({ date: '2024-01-15', description: 'AMAZON', amount: 99.99, type: 'debit', confidence: 0.9, sourceLine: Number.NaN });
    const b = makeTx({ date: '2024-01-15', description: 'AMAZON', amount: 99.99, type: 'debit', confidence: 0.7 });
    const merged = mergeChunkTransactions([a, b]);
    expect(merged.transactions).toHaveLength(1); // signature fallback applies
  });

  it('preserves first-seen order when numbered and numberless rows are mixed', () => {
    const first = makeTx({ date: '2024-01-01', description: 'First', amount: 10, type: 'debit', sourceLine: 10 });
    const middle = makeTx({ date: '2024-01-02', description: 'Middle', amount: 20, type: 'debit' });
    const last = makeTx({ date: '2024-01-03', description: 'Last', amount: 30, type: 'debit', sourceLine: 12 });

    const merged = mergeChunkTransactions([first, middle, last]);

    expect(merged.transactions.map((tx) => tx.description)).toEqual(['First', 'Middle', 'Last']);
  });
});

describe('createTransactionChunkPlan — header injection reserve', () => {
  const longLine =
    '2026-03-15 AMAZON SELLER SERVICES BANGALORE INR 2,499.00 DR Shopping ##'.padEnd(126, '.');
  const text = Array.from({ length: 600 }, () => longLine).join('\n');
  const overhead = (type: 'credit_card' | 'bank') =>
    `${EXTRACTION_SYSTEM_PROMPT}\n\n${buildTransactionsPrompt('', type, null)}`;
  const guardBudget = (chunkText: string, type: 'credit_card' | 'bank', ctx: number) =>
    calculateMaxOutputTokens(ctx, `${EXTRACTION_SYSTEM_PROMPT}\n\n${buildTransactionsPrompt(chunkText, type, null)}`);

  it('every chunk + one injected header line still passes the overflow guard', () => {
    // The header injected after sizing is the longest line of the statement (worst
    // case — the injected line always comes from this text). The reserve exists so
    // that chunk + injected line never trips the pre-flight guard.
    for (const ctx of [16384, 32768]) {
      for (const type of ['credit_card', 'bank'] as const) {
        const plan = createTransactionChunkPlan(text, ctx, overhead(type));
        expect(plan.chunkingUsed, `ctx=${ctx}`).toBe(true);
        for (const chunk of plan.chunks) {
          const withHeader = `${longLine}\n${chunk.text}`;
          expect(
            guardBudget(withHeader, type, ctx),
            `ctx=${ctx} type=${type} chunk=${chunk.index}`,
          ).not.toBe(0);
        }
      }
    }
  });
});
