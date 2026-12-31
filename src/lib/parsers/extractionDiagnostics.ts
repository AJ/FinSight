import { debugLog } from '@/lib/utils/debug';
import type { CurrencyTrace } from './currencyEvidence';

interface SourceRange { startLine: number; endLine: number }

/** Diagnostic identity only: never used to schedule, validate or merge work. */
export function createExtractionDiagnostics(stage: string, runId?: string) {
  let nextId = 0;
  const traces = new WeakMap<SourceRange, CurrencyTrace>();
  const identify = (range: SourceRange): CurrencyTrace => {
    let trace = traces.get(range);
    if (!trace) {
      trace = { runId, workId: `${stage}-${++nextId}`, cause: 'initial',
        sourceStartLine: range.startLine + 1, sourceEndLine: range.endLine + 1 };
      traces.set(range, trace);
    }
    return trace;
  };
  return {
    identify,
    derive(range: SourceRange, parents: SourceRange[], reason: string) {
      const parentTraces = parents.map(identify);
      const parentWorkIds = parentTraces.map(parent => parent.workId!);
      const inheritedCause = parentTraces.map(parent => parent.cause)
        .find(cause => cause?.endsWith('-split'));
      const trace = { ...identify(range), parentWorkIds,
        cause: reason.endsWith('-split') ? reason : inheritedCause ?? 'initial' };
      traces.set(range, trace);
      debugLog({ file: 'lib/parsers/extractionDiagnostics.ts', method: 'derive' }, `${stage}: work derived`, { ...trace, reason });
      return trace;
    },
  };
}

/** Render a separate diagnostic copy; preserve validation/retry feedback verbatim. */
export function describeValidationMessages(messages: readonly string[], parsed: unknown): string[] {
  const rows = Array.isArray(parsed) ? parsed
    : parsed && typeof parsed === 'object' && 'transactions' in parsed && Array.isArray(parsed.transactions)
      ? parsed.transactions : [];
  return messages.map(message => message.replace(/^Transaction\[(\d+)\]/, (_, index: string) => {
    const row: unknown = rows[Number(index)];
    const source: unknown = row && typeof row === 'object' && 'sourceLine' in row ? row.sourceLine : undefined;
    const reference = source == null ? 'source line missing'
      : typeof source === 'number' && Number.isSafeInteger(source) && source > 0
        ? `reported source line ${source}; association unverified` : 'reported source line invalid';
    return `Returned transaction ${Number(index) + 1} (${reference})`;
  }));
}
