import { expect, it } from 'vitest';
import { createClient } from '@/lib/llm/client';
import { getLiveLLMModel, getLiveLLMUrl } from './helpers';

it('ends an LM Studio stream when the consumer returns after text', async () => {
  const client = createClient('lmstudio');
  let receivedText = false;
  for await (const chunk of client.chatStream(getLiveLLMUrl(), getLiveLLMModel(),
    [{ role: 'user', content: 'Count from one to twenty, one number per line.' }],
    { responseFormat: 'text', maxOutputTokens: 128 })) {
    if (chunk.delta.trim()) { receivedText = true; break; }
  }
  expect(receivedText).toBe(true);
});

it('still delivers a normal completed LM Studio stream', async () => {
  const client = createClient('lmstudio');
  const chunks = [];
  for await (const chunk of client.chatStream(getLiveLLMUrl(), getLiveLLMModel(),
    [{ role: 'user', content: 'Reply with the word hello.' }],
    { responseFormat: 'text', maxOutputTokens: 128 })) chunks.push(chunk);
  expect(chunks.some(chunk => chunk.delta.trim())).toBe(true);
  expect(chunks.at(-1)).toMatchObject({ done: true, finishReason: 'stop' });
});
