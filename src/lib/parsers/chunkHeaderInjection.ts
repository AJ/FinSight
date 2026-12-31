import type { TransactionChunk } from './transactionChunking';

/**
 * A transaction table located by the geometry path (row-identity spec §3), with
 * line indexes already translated to the NUMBERED normalized text (0-based).
 */
export interface GeometryTable {
  headerLineIndex: number;
  dataRowLineIndexes: number[];
}

/**
 * Prefer the heading identified by PDF geometry. A verified model echo
 * is only a fallback when the section has no detected heading.
 */
export function geometryHeaderForChunk(
  chunk: Pick<TransactionChunk, 'startLine' | 'endLine'>,
  tables: GeometryTable[],
  numberedLines: string[],
  echoHeader: string | null = null,
): string | null {
  let hasTableHeader = false;
  for (const table of tables) {
    const overlapsRows = table.dataRowLineIndexes.some(
      (idx) => idx >= chunk.startLine && idx <= chunk.endLine,
    );
    const containsHeader =
      table.headerLineIndex >= chunk.startLine && table.headerLineIndex <= chunk.endLine;
    if (containsHeader) hasTableHeader = true;
    const headerLine = numberedLines[table.headerLineIndex];
    if (overlapsRows && !containsHeader && headerLine !== undefined) {
      return headerLine;
    }
  }
  // Do not prepend an earlier table heading to a different table.
  if (hasTableHeader || !echoHeader) return null;
  const index = Number.parseInt(echoHeader, 10) - 1;
  return index >= chunk.startLine && index <= chunk.endLine ? null : echoHeader;
}

/**
 * Fallback path: the model echoes the header line; trust it only when it is a
 * WHOLE line of the chunk it was read from (row-identity spec §3). A whole-line
 * match necessarily includes the leading line number, keeping the every-line-
 * starts-with-its-number shape intact. Returns the trimmed line to prepend, or
 * null when the echo is absent or unverifiable (→ no injection, current
 * behavior).
 */
export function verifiedEchoHeader(
  echoed: string | null | undefined,
  chunkText: string,
): string | null {
  if (typeof echoed !== 'string') return null;
  const candidate = echoed.trim();
  if (candidate === '') return null;
  return chunkText.split('\n').some((line) => line === candidate) ? candidate : null;
}
