import { describe, it, expect } from 'vitest';
import { prepareExtractionRequest } from '@/lib/llm/requestPreparation';
import { calculateMaxOutputTokens } from '@/lib/llm/contextWindow';

const SYSTEM = 'SYSTEM';

function buildRetryPrompt(prompt: string, previousOutput: string, errors: string[], attempt: number,
  opts: { contextWindowTokens?: number; systemPrompt: string; outputReserve?: number }) {
  return prepareExtractionRequest({ systemPrompt: opts.systemPrompt, prompt, contextLimit: opts.contextWindowTokens,
    output: { kind: 'fixed', tokens: opts.outputReserve ?? 1 },
    feedback: { previousOutput, errors, attempt } }).prompt;
}

describe('retry request preparation', () => {
  it('preserves the full answer reserve when the error list and response cannot both fit', () => {
    const result = prepareExtractionRequest({
      systemPrompt: SYSTEM, prompt: 'NUMBERED SOURCE\n1||SHOP||500.00',
      contextLimit: 500, output: { kind: 'fixed', tokens: 380 },
      feedback: { attempt: 2, previousOutput: 'invalid response'.repeat(1000),
        errors: ['Transaction[0] has the wrong debit/credit direction.', 'Oversized diagnostic '.repeat(1000)] },
    });
    expect(result.budget.status).toBe('fits');
    expect(result.budget.maxOutputTokens).toBeGreaterThanOrEqual(380);
    expect(result.prompt).toContain('1||SHOP||500.00');
    expect(result.prompt).toContain('wrong debit/credit direction');
    expect(result.prompt).not.toContain('Oversized diagnostic');
    expect(result.prompt).not.toContain('PREVIOUS OUTPUT');
  });

  it('reports insufficient budget when even compact feedback cannot fit', () => {
    const result = prepareExtractionRequest({
      systemPrompt: SYSTEM, prompt: 'SOURCE',
      contextLimit: 400, output: { kind: 'fixed', tokens: 390 },
      feedback: { attempt: 2, previousOutput: 'invalid response', errors: ['Invalid JSON'] },
    });
    expect(result.budget.status).toBe('does-not-fit');
    expect(result.prompt).toContain('SOURCE');
    expect(result.prompt).toContain('failed validation');
  });
  it('passes the overflow guard even when previousOutput exceeds the window', () => {
    const contextWindow = 2000;
    const base = 'BASE PROMPT'; // small, fits on its own
    // previousOutput far larger than the window
    const previousOutput = '{' + '"x":"y",'.repeat(8000) + '"z":1}';
    const prompt = buildRetryPrompt(base, previousOutput, ['Invalid JSON'], 2, {
      contextWindowTokens: contextWindow,
      systemPrompt: SYSTEM,
      outputReserve: 500,
    });
    // The whole retry prompt (system + prompt) must leave output room → guard returns > 0.
    const budget = calculateMaxOutputTokens(contextWindow, `${SYSTEM}\n\n${prompt}`);
    expect(budget).not.toBe(0);
    expect(budget).toBeGreaterThanOrEqual(500);
    expect(prompt).toContain('truncated');
  });

  it('includes previousOutput whole when it fits', () => {
    const base = 'BASE';
    const previousOutput = '{"small":1}';
    const prompt = buildRetryPrompt(base, previousOutput, ['err'], 2, {
      contextWindowTokens: 100000,
      systemPrompt: SYSTEM,
    });
    expect(prompt).toContain('{"small":1}');
    expect(prompt).not.toContain('truncated');
  });

  it('omits previousOutput when the base prompt alone leaves too little room', () => {
    const contextWindow = 2000;
    // A base prompt so large it already consumes most of the window.
    const base = 'B'.repeat(5000);
    const prompt = buildRetryPrompt(base, 'irrelevant', ['err'], 2, {
      contextWindowTokens: contextWindow,
      systemPrompt: SYSTEM,
    });
    expect(prompt).not.toContain('irrelevant');
  });

  it('bounds both excerpts and feedback even without a known capacity', () => {
    const result = prepareExtractionRequest({ systemPrompt: SYSTEM, prompt: 'original source',
      output: { kind: 'fixed', tokens: 500 },
      feedback: { attempt: 2, errors: ['invalid date'], previousOutput: 'prefix' + 'x'.repeat(2048) } });
    expect(result.prompt).toContain('original source');
    expect(result.prompt).toContain('invalid date');
    expect(result.prompt).toContain('x'.repeat(2048));
    expect(result.prompt).not.toContain('prefix');
    const large = buildRetryPrompt('source', 'old answer', ['x'.repeat(4097), 'invalid date'], 2, { systemPrompt: SYSTEM, contextWindowTokens: undefined });
    expect(large).toContain('invalid date');
    expect(large).not.toContain('x'.repeat(4097));
    expect(large).not.toContain('old answer');
  });

  it('retains a short previous response with unknown capacity', () => {
    const base = 'BASE';
    const previousOutput = '{"a":1,"b":2,"c":3}';
    const prompt = buildRetryPrompt(base, previousOutput, ['err'], 2, {
      contextWindowTokens: undefined,
      systemPrompt: SYSTEM,
    });
    expect(prompt).toContain('{"a":1,"b":2,"c":3}');
    expect(prompt).not.toContain('truncated');
  });
});
