/** Observational metadata only: never included in messages or model options. */
export interface RequestTrace {
  runId?: string;
  stage: string;
  workId: string;
  generationId: string;
  attempt: number;
  cause: string;
  parentWorkIds?: string[];
  sourceStartLine?: number;
  sourceEndLine?: number;
}

export interface TransportTrace extends RequestTrace {
  transportAttempt: number;
  requestId: string;
}

/** All traced generation requests carry correlation headers. Encode metadata as header values. */
export function diagnosticHeaders(trace?: TransportTrace): Record<string, string> {
  if (!trace) return {};
  const fields: Record<string, string | number | undefined> = {
    'X-Import-Run': trace.runId,
    'X-Extraction-Stage': trace.stage,
    'X-Extraction-Work': trace.workId,
    'X-Extraction-Generation': trace.generationId,
    'X-Extraction-Attempt': trace.attempt,
    'X-Transport-Attempt': trace.transportAttempt,
    'X-Request-Id': trace.requestId,
    'X-Extraction-Cause': trace.cause,
    'X-Extraction-Parent': trace.parentWorkIds?.join(','),
    'X-Source-Start-Line': trace.sourceStartLine,
    'X-Source-End-Line': trace.sourceEndLine,
  };
  return Object.fromEntries(Object.entries(fields)
    .filter((entry): entry is [string, string | number] => entry[1] !== undefined)
    .map(([key, value]) => [key, encodeURIComponent(String(value))]));
}
