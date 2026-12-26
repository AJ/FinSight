import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createClient } from '@/lib/llm/client';
import { useSettingsStore } from '@/lib/store/settingsStore';

const boundary = vi.fn<typeof fetch>();
const encoder = new TextEncoder();
beforeEach(() => {
  boundary.mockReset();
  vi.stubGlobal('fetch', boundary);
  useSettingsStore.setState({ tokenBudgetProfiles: {} });
});
afterEach(() => { vi.unstubAllGlobals(); });

function stream() {
  return createClient('lmstudio').chatStream('http://localhost:1234', 'model',
    [{ role: 'user', content: 'a'.repeat(1200) }], { responseFormat: 'text', stage: 'chat' });
}

it('delivers each word before the next is sent, including a split UTF-8 character', async () => {
  let send!: (bytes: Uint8Array) => void;
  boundary.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
    start(controller) { send = bytes => controller.enqueue(bytes); },
  })));
  const iterator = stream()[Symbol.asyncIterator]();
  for (const content of ['Hello', ' world', '₹']) {
    const bytes = encoder.encode('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n');
    for (const b of bytes) send(Uint8Array.of(b));
    expect((await iterator.next()).value).toMatchObject({ delta: content, done: false });
  }
  send(encoder.encode('data: [DONE]\n\n'));
  expect((await iterator.next()).value.done).toBe(true);
  await iterator.return?.();
});

it.each([300, -1, 2.4, 'invalid'])('records at most one usable input measurement for %s tokens', async count => {
  const usage = { prompt_tokens: count, completion_tokens: 2 };
  const events = [{ choices: [{ delta: { role: 'assistant' } }] },
    { choices: [{ delta: { content: 'Hello' }, finish_reason: 'stop' }] },
    { choices: [], usage }, { choices: [], usage }];
  boundary.mockResolvedValueOnce(new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]'));
  const chunks = [];
  for await (const chunk of stream()) chunks.push(chunk);
  expect(chunks.map(c => c.delta).join('')).toBe('Hello');
  expect(chunks.filter(c => c.usage)).toHaveLength(count === 300 ? 1 : 0);
  expect(Object.values(useSettingsStore.getState().tokenBudgetProfiles).flatMap(p => p.inputs))
    .toEqual(count === 300 ? [{ characters: 1200, tokens: 300 }] : []);
});
