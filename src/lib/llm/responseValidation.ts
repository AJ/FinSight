import { LLMError, type FinishReason, type TokenUsage } from './types';

/** Read a successful HTTP reply without misclassifying malformed JSON as a connection failure. */
export async function readSuccessfulJson(response: Response, provider: string): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new LLMError(`${provider} returned invalid JSON.`, 'invalid-response', { cause: error });
    }
    throw error;
  }
}

export function requireResponseObject(value: unknown, provider: string, field: string): Record<string, unknown> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new LLMError(`${provider} returned an invalid response: ${field} must be an object.`, 'invalid-response');
}

export function requireResponseText(value: unknown, provider: string, field: string): string {
  if (typeof value === 'string') return value;
  throw new LLMError(`${provider} returned an invalid response: ${field} must be text.`, 'invalid-response');
}

export function optionalTokenCount(value: unknown, provider: string, field: string): number {
  if (value == null) return 0;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  throw new LLMError(`${provider} returned an invalid response: ${field} must be a nonnegative token count.`, 'invalid-response');
}

// Older servers may omit completion details. An explicit interruption is
// different, even if the returned text happens to be valid JSON.
export function generationFinish(provider: string, reason: unknown, done?: unknown): FinishReason {
  if (done !== undefined && done !== true) {
    throw new LLMError(`${provider} did not complete generation.`, 'invalid-response');
  }
  if (reason === 'length' || reason === 'stop') return reason;
  if (reason == null) return done === true ? 'stop' : null;
  throw new LLMError(`${provider} did not complete generation.`, 'invalid-response');
}

export function streamUsage(prompt: unknown, completion: unknown): TokenUsage | undefined {
  // Statistics are optional. A bad counter must never interrupt valid prose.
  if (prompt == null && completion == null) return;
  const valid = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  const input = prompt ?? 0;
  const output = completion ?? 0;
  if (valid(input) && valid(output)) return { promptTokens: input, completionTokens: output };
}

export function streamRecord(data: string, provider: string): Record<string, unknown> {
  try {
    return requireResponseObject(JSON.parse(data), provider, 'stream message');
  } catch (cause) {
    throw new LLMError(`${provider} sent a damaged message. The reply is incomplete.`, 'invalid-response', { cause });
  }
}
