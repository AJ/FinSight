import type { AdapterOptions, FailureKind } from './types';

/** Validate the response format contract before either provider sends a request. */
export function assertStructuredOptions(options: Pick<AdapterOptions, 'responseFormat' | 'responseSchema' | 'schemaName'>): void {
  if (options.responseFormat === 'json' && !options.responseSchema) {
    throw new Error('responseFormat "json" requires responseSchema');
  }
  if (options.responseFormat === 'json' && !options.schemaName) {
    throw new Error('responseFormat "json" requires schemaName');
  }
  if (options.responseFormat === 'text' && options.responseSchema) {
    throw new Error('responseFormat "text" must not include responseSchema');
  }
}

/** Classify HTTP failures consistently before provider-specific body inspection. */
export function statusToKind(status: number): FailureKind {
  if (status === 404) return 'model-missing';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 500) return 'server-error';
  return 'request-rejected';
}
