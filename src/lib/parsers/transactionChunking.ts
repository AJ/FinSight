import type { ExtractedTransaction } from '@/types/extractedTransaction';
import { debugLog } from '@/lib/utils/debug';
import { transactionOutputDemand, type BudgetDecision } from '@/lib/llm/contextWindow';
import { prepareExtractionRequest } from '@/lib/llm/requestPreparation';

// Static (guard-skipped) path: used when the context window is unknown, so there is no
// overflow budget to honor — chunking here is purely for LLM attention/friendliness.
const CHUNK_TRIGGER_CHAR_THRESHOLD = 12000;
const CHUNK_TRIGGER_LINE_THRESHOLD = 250;
const CHUNK_TARGET_LINE_COUNT = 180;
// Re-include these source lines so either request can extract a boundary transaction.
export const CHUNK_OVERLAP_LINE_COUNT = 5;
const MIN_SHRINK_LINES = 24;

export interface TransactionChunkPlan {
  chunkingUsed: boolean;
  chunkTriggerReason: 'single_shot' | 'char_threshold' | 'line_threshold' | 'char_and_line_threshold' | 'sequential_budget';
  normalizedTextLength: number;
  normalizedLineCount: number;
  contextWindowTokens?: number;
  overlapBudgetInsufficient?: boolean;
  chunks: TransactionChunk[];
}

export interface TransactionChunk {
  index: number;
  totalChunks: number;
  startLine: number;
  endLine: number;
  lineCount: number;
  isFirst: boolean;
  isLast: boolean;
  overlapStartLine: number | null;
  text: string;
}

export interface ChunkRunDiagnostics {
  chunkIndex: number;
  startLine: number;
  endLine: number;
  lineCount: number;
  retriesAttempted: number;
  success: boolean;
  extractedTransactionCount: number;
  droppedTransactionCount: number;
  warnings: string[];
  errors: string[];
}

export interface MergedChunkTransactions {
  transactions: ExtractedTransaction[];
  duplicatesRemoved: number;
}

/**
 * Plan how to split `normalizedText` into chunks for transaction extraction.
 *
 * Two regimes:
 *  - **Budgeted** (preferred): the production caller builds the complete candidate
 *    request, including prompt and headers. The common calculator assesses its input
 *    and answer requirements. This module chooses source ranges, not token formulas.
 *    An individually oversized line remains intact for an explicit dispatcher error;
 *    a planning estimate cannot guarantee model output length or row completeness.
 *  - **Static** (guard skipped): when the context window is unknown, there is no overflow
 *    budget to honor, so chunking uses fixed char/line thresholds purely for LLM attention.
 *
 * When `contextWindowTokens` is provided, `overheadText` MUST be provided too — otherwise the
 * guard is active but the chunker cannot size against it, so the call falls back to the static
 * regime (which may not satisfy the guard). The sole production caller (pipeline.ts) always
 * passes both.
 */
export function createTransactionChunkPlan(
  normalizedText: string,
  contextWindowTokens?: number,
  overheadText?: string,
  transactionRowCount?: number,
  budgetForRange?: (text: string, startLine: number, endLine: number) => BudgetDecision,
): TransactionChunkPlan {
  const lines = normalizedText.split('\n');
  const normalizedTextLength = normalizedText.length;
  const normalizedLineCount = lines.length;

  const guardAligned = !!contextWindowTokens && overheadText !== undefined;

  if (guardAligned) {
    // Splitting cannot repair an overhead-only overflow. Keep one range so the
    // dispatcher reports the capacity problem without generating tiny requests.
    if (prepareExtractionRequest({ contextLimit: contextWindowTokens, systemPrompt: '', prompt: overheadText,
      output: { kind: 'fixed', tokens: 0 } }).budget.status === 'does-not-fit') {
      return singleShotPlan(normalizedText, lines, normalizedTextLength, normalizedLineCount, contextWindowTokens);
    }
    const budget = budgetForRange ?? ((text: string, start: number, end: number) => prepareExtractionRequest({
      contextLimit: contextWindowTokens, systemPrompt: '', prompt: overheadText + text,
      output: transactionOutputDemand(text, transactionRowCount !== undefined && start === 0 && end === lines.length - 1
        ? transactionRowCount : end - start + 1),
    }).budget);
    if (budget(normalizedText, 0, lines.length - 1).status !== 'does-not-fit') {
      return singleShotPlan(normalizedText, lines, normalizedTextLength, normalizedLineCount, contextWindowTokens);
    }
    const chunks = partitionLines(lines, (start) => {
      let end = start + 1;
      while (end < lines.length) {
        const text = lines.slice(start, end + 1).join('\n');
        if (budget(text, start, end).status === 'does-not-fit') break;
        end++;
      }
      return end;
    });
    if (!chunks) {
      return {
        ...singleShotPlan(normalizedText, lines, normalizedTextLength, normalizedLineCount, contextWindowTokens),
        overlapBudgetInsufficient: true,
      };
    }
    return {
      chunkingUsed: true,
      chunkTriggerReason: 'char_threshold',
      normalizedTextLength,
      normalizedLineCount,
      contextWindowTokens,
      chunks: finalize(chunks),
    };
  }

  // Static regime (guard skipped / window unknown).
  const exceedsCharThreshold = normalizedTextLength > CHUNK_TRIGGER_CHAR_THRESHOLD;
  const exceedsLineThreshold = normalizedLineCount > CHUNK_TRIGGER_LINE_THRESHOLD;

  let chunkTriggerReason: TransactionChunkPlan['chunkTriggerReason'] = 'single_shot';
  if (exceedsCharThreshold && exceedsLineThreshold) {
    chunkTriggerReason = 'char_and_line_threshold';
  } else if (exceedsCharThreshold) {
    chunkTriggerReason = 'char_threshold';
  } else if (exceedsLineThreshold) {
    chunkTriggerReason = 'line_threshold';
  }

  if (chunkTriggerReason === 'single_shot') {
    return singleShotPlan(normalizedText, lines, normalizedTextLength, normalizedLineCount, contextWindowTokens);
  }

  const chunks = partitionLines(lines, start => Math.min(start + CHUNK_TARGET_LINE_COUNT, lines.length));
  return {
    chunkingUsed: true,
    chunkTriggerReason,
    normalizedTextLength,
    normalizedLineCount,
    contextWindowTokens,
    chunks: finalize(chunks ?? []),
  };
}

function singleShotPlan(
  text: string,
  lines: string[],
  normalizedTextLength: number,
  normalizedLineCount: number,
  contextWindowTokens?: number,
): TransactionChunkPlan {
  return {
    chunkingUsed: false,
    chunkTriggerReason: 'single_shot',
    normalizedTextLength,
    normalizedLineCount,
    contextWindowTokens,
    chunks: [
      {
        index: 0,
        totalChunks: 1,
        startLine: 0,
        endLine: Math.max(lines.length - 1, 0),
        lineCount: lines.length,
        isFirst: true,
        isLast: true,
        overlapStartLine: null,
        text,
      },
    ],
  };
}

/** Partition source lines while retaining enough overlap and advancing coverage. */
function partitionLines(lines: string[], endFor: (start: number) => number): TransactionChunk[] | null {
  const chunks: TransactionChunk[] = [];
  let startLine = 0;

  while (startLine < lines.length) {
    const endExclusive = endFor(startLine);
    if (endExclusive < lines.length && endExclusive - startLine <= CHUNK_OVERLAP_LINE_COUNT) return null;
    const chunkLines = lines.slice(startLine, endExclusive);
    chunks.push(buildChunk(chunks.length, startLine, endExclusive, chunkLines));

    if (endExclusive >= lines.length) break;
    startLine = endExclusive - CHUNK_OVERLAP_LINE_COUNT;
  }

  return chunks;
}

export function splitTransactionChunk(chunk: TransactionChunk): TransactionChunk[] | null {
  if (chunk.lineCount <= MIN_SHRINK_LINES) return null;
  const lines = chunk.text.split('\n');
  const target = Math.ceil((lines.length + CHUNK_OVERLAP_LINE_COUNT) / 2);
  const children = partitionLines(lines, start => Math.min(start + target, lines.length));
  return children?.map((child, index) => ({
    ...chunk,
    startLine: chunk.startLine + child.startLine,
    endLine: chunk.startLine + child.endLine,
    lineCount: child.lineCount,
    text: child.text,
    isFirst: index === 0 && chunk.isFirst,
    isLast: index === children.length - 1 && chunk.isLast,
    overlapStartLine: index === 0 ? chunk.overlapStartLine : chunk.startLine + child.startLine,
  })) ?? null;
}

function buildChunk(
  index: number,
  startLine: number,
  endExclusive: number,
  chunkLines: string[],
): TransactionChunk {
  return {
    index,
    totalChunks: 0,
    startLine,
    endLine: Math.max(endExclusive - 1, startLine),
    lineCount: chunkLines.length,
    isFirst: false,
    isLast: false,
    overlapStartLine: startLine === 0 ? null : startLine,
    text: chunkLines.join('\n'),
  };
}

function finalize(chunks: TransactionChunk[]): TransactionChunk[] {
  const totalChunks = chunks.length;
  return chunks.map((chunk, index) => ({
    ...chunk,
    index,
    totalChunks,
    isFirst: index === 0,
    isLast: index === totalChunks - 1,
  }));
}

function normalizeDescription(description: string | undefined): string {
  return (description ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function getConfidence(tx: ExtractedTransaction): number {
  return typeof tx.confidence === 'number' ? tx.confidence : -1;
}

const mergeConflictFields = [
  'date', 'amount', 'type', 'localCurrency', 'isInternationalTransaction',
  'originalCurrency', 'originalAmount', 'balance',
] as const;

function hasDomesticOriginalChargePlaceholder(tx: ExtractedTransaction): boolean {
  return tx.isInternationalTransaction === false
    && (tx.originalCurrency == null || (typeof tx.originalCurrency === 'string' && tx.originalCurrency.trim() === ''))
    && (tx.originalAmount == null || tx.originalAmount === 0);
}

export function getMergeConflictFields(a: ExtractedTransaction, b: ExtractedTransaction): string[] {
  const bothMissingOriginalCharge = hasDomesticOriginalChargePlaceholder(a) && hasDomesticOriginalChargePlaceholder(b);
  const fields: string[] = mergeConflictFields.filter(field => {
    if (bothMissingOriginalCharge && (field === 'originalCurrency' || field === 'originalAmount')) return false;
    return (a[field] ?? null) !== (b[field] ?? null);
  });
  if (normalizeDescription(a.description) !== normalizeDescription(b.description)) fields.push('description');
  return fields;
}

/** Validate references within this request; do not demand agreement with another model response. */
export function validateNumberedTransactions(
  rows: readonly ExtractedTransaction[], eligible: ReadonlySet<number>,
  responseIndexes?: readonly number[],
): string[] {
  const seen = new Set<number>();
  const errors: string[] = [];
  rows.forEach((row, position) => {
    const index = responseIndexes?.[position] ?? position;
    const line = row.sourceLine;
    if (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1 || !eligible.has(line)) {
      errors.push(`Transaction[${index}]: sourceLine must identify a non-header source-body line supplied in this request. Re-read its printed line prefix; do not invent a reference or emit an unlinked transaction.`);
      return;
    }
    if (seen.has(line)) {
      errors.push(`Transaction[${index}]: sourceLine ${line} occurs more than once in this response. Re-read the source occurrence; original and billed amounts belong to one transaction, not separate records. Do not silently combine distinct transactions if this reference is ambiguous.`);
    }
    seen.add(line);
  });
  return errors;
}

export function mergeChunkTransactions(
  transactions: ExtractedTransaction[],
  runId?: string,
): MergedChunkTransactions {
  // Only repeated readings of the same source line overlap. A Map preserves
  // the first position when a later, more confident read wins.
  const bySourceLine = new Map<number, ExtractedTransaction>();
  let duplicatesRemoved = 0;

  const better = (a: ExtractedTransaction, b: ExtractedTransaction): ExtractedTransaction =>
    getConfidence(b) > getConfidence(a) ? b : a;

  for (const tx of transactions) {
    if (tx.sourceLine === undefined || !Number.isSafeInteger(tx.sourceLine) || tx.sourceLine < 1) {
      throw new Error('Numbered extraction cannot merge a transaction without a valid sourceLine');
    }
    const existing = bySourceLine.get(tx.sourceLine);
    if (!existing) {
      bySourceLine.set(tx.sourceLine, tx);
      continue;
    }
    duplicatesRemoved++;
    const kept = better(existing, tx);
    const dropped = kept === existing ? tx : existing;
    const differingFields = getMergeConflictFields(kept, dropped);
    if (differingFields.length > 0) {
      debugLog({ file: 'lib/parsers/transactionChunking.ts', method: 'mergeChunkTransactions' }, 'chunkMerge: conflict', {
        runId,
        sourceLine: tx.sourceLine,
        differingFields,
        keptConfidence: kept.confidence,
        droppedConfidence: dropped.confidence,
      });
    }
    debugLog({ file: 'lib/parsers/transactionChunking.ts', method: 'mergeChunkTransactions' }, 'chunkMerge', 'Same sourceLine extracted twice; collapsed by line number', {
      runId,
      sourceLine: tx.sourceLine,
    });
    debugLog({ file: 'lib/parsers/transactionChunking.ts', method: 'mergeChunkTransactions', sensitive: true }, 'chunkMerge: sourceLine duplicate details', { runId, kept, dropped });
    bySourceLine.set(tx.sourceLine, kept);
  }
  return { transactions: [...bySourceLine.values()], duplicatesRemoved };
}

export function getDroppedTransactionCount(debugInfo: unknown): number {
  if (!debugInfo || typeof debugInfo !== 'object') {
    return 0;
  }

  const maybeDebug = debugInfo as {
    droppedTransactions?: Array<unknown>;
  };

  return Array.isArray(maybeDebug.droppedTransactions)
    ? maybeDebug.droppedTransactions.length
    : 0;
}
