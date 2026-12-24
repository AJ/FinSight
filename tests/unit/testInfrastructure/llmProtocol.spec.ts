import { describe, it, expect } from 'vitest';
import { TYPE_DETECTION_PROMPT, BANK_SUMMARY_PROMPT, CC_SUMMARY_PROMPT, BANK_TRANSACTIONS_PROMPT, CC_TRANSACTIONS_PROMPT, CC_REWARDS_PROMPT } from '@/lib/parsers/prompts';
import { CATEGORIZATION_SYSTEM_PROMPT } from '@/lib/categorization/prompts';
import { completionReply, discoveryReply, extractionStage, requestPrompt } from '../../mocks/llmProtocol';
import { createMockOllamaServer } from '../parsers/helpers/mockOllamaServer';

describe('declared LLM transport contracts', () => {
  it.each([
    [TYPE_DETECTION_PROMPT, 'typeDetection'], [BANK_SUMMARY_PROMPT, 'summary'], [CC_SUMMARY_PROMPT, 'summary'],
    [BANK_TRANSACTIONS_PROMPT, 'transactions'], [CC_TRANSACTIONS_PROMPT, 'transactions'],
    [CC_REWARDS_PROMPT, 'rewards'], [CATEGORIZATION_SYSTEM_PROMPT, 'categorization'],
  ])('recognizes the actual production prompt %#', (prompt, stage) => {
    expect(extractionStage(prompt)).toBe(stage);
  });
  it.each(['', 'transaction reward statementDate openingBalance', 'x'.repeat(3000)])('rejects an undeclared task %#', prompt => {
    expect(() => extractionStage(prompt)).toThrow('Unexpected LLM test task');
  });
  it('does not treat task-like text inside statement data as a different stage', () => {
    expect(extractionStage(BANK_TRANSACTIONS_PROMPT.replace('{RAW_TEXT}', TYPE_DETECTION_PROMPT))).toBe('transactions');
    expect(() => extractionStage('Unknown task\nINPUT\n' + BANK_TRANSACTIONS_PROMPT)).toThrow();
  });
  it('validates both prompt envelopes without coercing malformed content', () => {
    expect(requestPrompt({ prompt: 'text' })).toBe('text');
    expect(requestPrompt({ messages: [{ role: 'system', content: 'task' }, { role: 'user', content: 'data' }] })).toBe('task\ndata');
    for (const body of [null, {}, { messages: [] }, { messages: [{ content: null }] }]) expect(() => requestPrompt(body)).toThrow();
  });
  it('keeps model-list envelopes distinct from completions and rejects unsupported methods', () => {
    expect(discoveryReply('GET', '/v1/models')).toEqual({ object: 'list', data: [{ id: 'test-model', object: 'model' }] });
    expect(discoveryReply('GET', '/api/tags')).toEqual({ models: [{ name: 'test-model', model: 'test-model' }] });
    expect(discoveryReply('GET', '/api/v1/models')).toEqual({ models: [{ key: 'test-model', loaded_instances: [{ config: { context_length: 8192 } }] }] });
    expect(discoveryReply('POST', '/v1/models')).toBeUndefined();
    expect(completionReply('POST', '/api/generate', '{}')).toMatchObject({ response: '{}', done: true });
    expect(completionReply('POST', '/v1/chat/completions', '{}')).toMatchObject({ choices: [{ message: { content: '{}' } }] });
    expect(() => completionReply('GET', '/v1/chat/completions', '{}')).toThrow();
    expect(() => completionReply('POST', '/v1/models', '{}')).toThrow();
  });
  it('rejects malformed JSON and unknown tasks through the real HTTP server without killing it', async () => {
    const server = await createMockOllamaServer('bank');
    try {
      for (const body of ['{', JSON.stringify({ prompt: 'unknown transaction stage' })]) {
        const response = await fetch(`${server.baseUrl}/api/generate`, { method: 'POST', body });
        expect(response.status).toBe(422);
        expect(await response.json()).toEqual({ error: 'Unexpected extraction test request' });
      }
      const listing = await fetch(`${server.baseUrl}/api/tags`);
      expect(listing.status).toBe(200);
      expect(await listing.json()).toEqual({ models: [{ name: 'test-model' }] });
    } finally { await server.close(); }
  });
});
