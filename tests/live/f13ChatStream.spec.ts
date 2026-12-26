import { expect, it } from 'vitest';
import { createClient } from '@/lib/llm/client';
import { getLiveLLMModel, getLiveLLMUrl } from './helpers';

it('delivers multiple text deltas through the real LM Studio streaming adapter', async () => {
  const chunks = [];
  for await (const chunk of createClient('lmstudio').chatStream(getLiveLLMUrl(), getLiveLLMModel(),
    [{ role: 'user', content: 'In about 100 words, explain why a spending total should exclude income.' }],
    { responseFormat: 'text', maxOutputTokens: 256 })) chunks.push(chunk);
  expect(chunks.filter(chunk => chunk.delta.trim()).length).toBeGreaterThan(1);
  expect(chunks.at(-1)).toMatchObject({ done: true, finishReason: 'stop' });
});
