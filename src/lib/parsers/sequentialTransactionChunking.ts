import type { BudgetDecision } from '@/lib/llm/contextWindow';
import type { StatementTableInfo } from './extraction/extractionTypes';
import { DATE_MONTH_SEP, extractDateFromText } from './dateParser';
import { CHUNK_OVERLAP_LINE_COUNT, type TransactionChunk } from './transactionChunking';

const PREFERRED_OUTPUT_UTILIZATION = 0.9;

export function createSequentialRowCounter(lines: readonly string[], tables: readonly StatementTableInfo[]) {
  const tableRows = new Set(tables.flatMap(table => table.dataRowLineIndexes));
  const headers = new Set(tables.map(table => table.headerLineIndex));
  const tableCoverageDelta = Array<number>(lines.length + 1).fill(0);
  for (const table of tables) {
    if (table.dataRowLineIndexes.length === 0) continue;
    const last = table.dataRowLineIndexes.reduce((end, row) => Math.max(end, row), table.headerLineIndex);
    tableCoverageDelta[table.headerLineIndex]++;
    tableCoverageDelta[last + 1]--;
  }
  let coverage = 0;
  const prefix = [0];
  for (const [index, line] of lines.entries()) {
    coverage += tableCoverageDelta[index];
    const candidate = !headers.has(index) && (tableRows.has(index) ||
      (coverage === 0 && (extractDateFromText(line) !== null || DATE_MONTH_SEP.test(line))));
    prefix.push(prefix[index] + Number(candidate));
  }
  return (start: number, end: number) => prefix[end + 1] - prefix[start] || end - start + 1;
}

export function sequentialRange(
  lines: readonly string[], startLine: number, endLine: number, index: number,
): TransactionChunk {
  return {
    index, totalChunks: 0, startLine, endLine, lineCount: endLine - startLine + 1,
    isFirst: startLine === 0, isLast: endLine === lines.length - 1,
    overlapStartLine: startLine === 0 ? null : startLine,
    text: lines.slice(startLine, endLine + 1).join('\n'),
  };
}

/** Choose the farthest preferred end. A range estimate can decrease when the first
 * plausible transaction is found, so a failed short candidate cannot end the scan. */
export function selectSequentialRequest<T extends { budget: BudgetDecision }>(
  lines: readonly string[], pending: TransactionChunk, prepare: (range: TransactionChunk) => T,
  preferredOutputLimit = Infinity,
) {
  const minEnd = Math.min(pending.endLine, pending.startLine + CHUNK_OVERLAP_LINE_COUNT);
  let smallestFitting: { range: TransactionChunk; request: T } | undefined;
  for (let end = pending.endLine; end >= minEnd; end--) {
    const range = end === pending.endLine ? pending : sequentialRange(lines, pending.startLine, end, pending.index);
    const request = prepare(range);
    const { status, outputReserve, maxOutputTokens } = request.budget;
    if (status !== 'fits' || maxOutputTokens === undefined) continue;
    const preferred = outputReserve <= preferredOutputLimit
      && outputReserve <= Math.floor(maxOutputTokens * PREFERRED_OUTPUT_UTILIZATION);
    if (preferred) return { range, request, selection: 'preferred' };
    // Removing the first dated line can increase the estimate. If even the
    // minimum range fails, keep the shortest fit within the recovery limit.
    if (end === minEnd) return { range, request, selection: 'minimum-progress' };
    if (outputReserve <= preferredOutputLimit) smallestFitting = { range, request };
  }
  return smallestFitting ? { ...smallestFitting, selection: 'smallest-fitting' } : null;
}
