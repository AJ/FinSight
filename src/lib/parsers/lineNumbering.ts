import type { StatementTableInfo } from './extraction/extractionTypes';
import { alignTableColumns } from './tableColumnAlignment';

/**
 * Row-identity line numbering (spec §2): prefix every line of the transactions
 * input with its 1-based line number followed by `||`. Applied to a LOCAL copy
 * inside runTransactionExtraction — no other pass ever sees numbered text.
 * Consumers may address line N of the original text as
 * `numberStatementLines(text).split('\n')[N - 1]`.
 */
export function numberStatementLines(text: string): string {
  return text
    .split('\n')
    .map((line, index) => `${index + 1}||${line}`)
    .join('\n');
}

/** Eligible body references use the same zero-based source indexes as the chunker. */
export function transactionSourceReferences(
  sourceLines: readonly string[], startLine: number, endLine: number,
  headerIndexes: readonly number[] = [],
): ReadonlySet<number> {
  const headers = new Set(headerIndexes);
  const references = new Set<number>();
  for (let index = Math.max(0, startLine); index <= Math.min(endLine, sourceLines.length - 1); index++) {
    if (!headers.has(index) && sourceLines[index].trim()) references.add(index + 1);
  }
  return references;
}

/**
 * Credit-card request representation. Align repeated table layouts, then label
 * cell positions to make header/value associations explicit. Quote every cell
 * (including empty ones). Keep separate markers in their original cells.
 * Format BEFORE chunk planning so its extra tokens and echoed headers are
 * accounted for. Line count/order stay identical to the verification source.
 */
export function formatCreditCardTransactionInput(
  text: string,
  tables: StatementTableInfo[] = [],
): string {
  const indexed = alignTableColumns(text, tables).split('\n').map(line => line.includes('||')
    ? line.split('||').map((cell, index) => `[${index + 1}] ${JSON.stringify(cell)}`).join('||')
    : line);
  return numberStatementLines(indexed.join('\n'));
}
