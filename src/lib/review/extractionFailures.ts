import type { ReviewSessionPayload } from '@/lib/pipelines/types';
import type { ExtractionFailure, ParsingError } from '@/lib/parsers/contracts';

type ExtractionContext = Pick<ReviewSessionPayload, 'format' | 'warnings' | 'sourceMetadata'>;

/** Persist only location/reason, not failed raw rows or another copy of the file. */
export function failuresFromParsingErrors(errors: ParsingError[], format: ReviewSessionPayload['format']): ExtractionFailure[] {
  const unique = new Map<string, ExtractionFailure>();
  for (const error of errors) {
    const failure = {
      location: error.location ?? (error.rowIndex >= 0
        ? `${format === 'csv' ? 'CSV' : 'Excel'} data record ${error.rowIndex + 1}` : 'File structure'),
      reason: error.errorMessage.replace(/^Row \d+:\s*/, ''),
    };
    unique.set(JSON.stringify([failure.location, failure.reason]), failure);
  }
  return [...unique.values()];
}

/** One gate shared by upload, review and finalization; preserves PDF compatibility. */
export function getExtractionFailures(context: ExtractionContext | null): ExtractionFailure[] {
  if (!context) return [];
  const failures = [...(context.sourceMetadata?.extractionFailures ?? [])];
  const locations = new Set(failures.map(failure => failure.location));
  for (const chunk of context.sourceMetadata?.failedChunks ?? []) {
    if (!locations.has(chunk)) {
      failures.push({ location: chunk, reason: 'Section failed to extract.' });
      locations.add(chunk);
    }
  }
  // Pre-fix tabular reviews retain only this exact parser-generated warning.
  // Do not recover lost row details or treat arbitrary advisory warnings as failures.
  if (context.format !== 'pdf' && context.sourceMetadata?.extractionFailures === undefined) {
    const warning = context.warnings?.find(value => /^[1-9]\d* row\(s\) failed to parse\. Check debug logs for details\.$/.test(value));
    if (warning) failures.push({ location: 'Earlier extraction', reason: `${warning.split('. Check')[0]}. Row details were not retained; restart this import.` });
  }
  return failures;
}

export function extractionRecoveryInstruction(format: ReviewSessionPayload['format']): string {
  return format === 'pdf'
    ? 'Cancel this review, then select the statement file again to restart extraction.'
    : 'Cancel this review, correct the source file, then select it again to restart extraction.';
}
