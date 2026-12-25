import { setTestContext, withModelDiscovery } from '../helpers/modelTransport';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { createClient } from '@/lib/llm/client';
import { ENFORCE_JSON_SCHEMA_ON_WIRE } from '@/lib/llm/types';
import { buildCategorizationSchema } from '@/lib/categorization/batchContract';
import { SourceType } from '@/models/SourceType';
import { categorizeTransactions } from '@/lib/categorization/aiCategorizer';
import { makeTransaction } from '../factories';
import { discoveryReply } from '../../mocks/llmProtocol';



beforeEach(() => setTestContext({ contextLength: 16384 }));
afterEach(() => vi.unstubAllGlobals());

describe('schema enforcement stays disabled with the real compatibility default', () => {
  it('sends no schema through the categorizer, validates the returned IDs locally and makes no repair request for an omission', async () => {
    const transactions = [
      makeTransaction({ id: 'credit', type: 'credit', sourceType: SourceType.CreditCard }),
      makeTransaction({ id: 'tax', type: 'debit', sourceType: SourceType.CreditCard }),
    ];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = new URL(String(input));
      const listing = discoveryReply(init?.method ?? 'GET', url.pathname, 16384);
      if (listing !== undefined) return Response.json(listing);
      if (init?.method !== 'POST' || url.pathname !== '/v1/chat/completions') throw new Error(`Unexpected request to ${url.pathname}`);
      return Response.json({
        choices: [{ message: { content: JSON.stringify({
          credit: { classificationStatus: 'unresolved', reason: 'The receipt purpose is not established.' },
        }) }, finish_reason: 'stop' }],
      });
    });
    vi.stubGlobal('fetch', fetch);
    const results = await categorizeTransactions(transactions, {
      provider: 'lmstudio', model: 'test-model', baseUrl: 'http://localhost:1234', statementType: 'credit_card',
    });
    const generations = fetch.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(generations).toHaveLength(1);
    const request = JSON.parse(String(generations[0][1]?.body));
    expect(request).not.toHaveProperty('response_format');
    expect(request.messages[1].content).toContain('"id":"credit"');
    expect(request.messages[1].content).toContain('"id":"tax"');
    expect(results[0]).toMatchObject({ classificationStatus: 'unresolved', reason: 'The receipt purpose is not established.' });
    expect(results[1]).toMatchObject({ source: 'keyword', classificationIssue: { kind: 'omitted' } });
  });

  it('preserves finish reason without enabling schemas for categorization or extraction', async () => {
    expect(ENFORCE_JSON_SCHEMA_ON_WIRE).toBe(false);
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify({
      choices: [{ message: { content: '{}' }, finish_reason: 'length' }],
    }))));
    vi.stubGlobal('fetch', fetch);
    const schema = buildCategorizationSchema([{ id: 'credit', description: 'Merchant credit', amount: 2, type: 'credit', sourceType: SourceType.CreditCard }]);
    const client = createClient('lmstudio');
    const result = await client.generateWithUsage('http://localhost:1234', 'model', 'Classify', {
      responseFormat: 'json', responseSchema: schema, schemaName: 'categorization', stage: 'categorize',
    });
    expect(result.finishReason).toBe('length');
    expect(JSON.parse(fetch.mock.calls[0][1].body)).not.toHaveProperty('response_format');
    await client.generateWithUsage('http://localhost:1234', 'model', 'Extract', {
      responseFormat: 'json', responseSchema: schema, schemaName: 'cc_transactions', stage: 'extract',
    });
    expect(JSON.parse(fetch.mock.calls[1][1].body)).not.toHaveProperty('response_format');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not enable untested Ollama schema decoding', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ response: '{}', done_reason: 'stop' })));
    vi.stubGlobal('fetch', fetch);
    await createClient('ollama').generateWithUsage('http://localhost:11434', 'model', 'Classify', {
      responseFormat: 'json', responseSchema: { type: 'object' }, schemaName: 'categorization',
    });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).not.toHaveProperty('format');
  });
});

const valid = JSON.stringify({ cafe: { classificationStatus:'resolved', transactionSubType:'purchase', category:'dining', confidence:0.95 } });
const options = { provider:'lmstudio', baseUrl:'http://localhost:1234', model:'test-model' } as const;
const cafe = () => makeTransaction({ id:'cafe', type:'debit', description:'Corner cafe', sourceType:SourceType.Bank });

it.each([
  ['length', '', 'truncated'], ['length', valid, 'truncated'], [undefined, valid, undefined],
])('handles finish reason %s and content %s without repair requests', async (finish, content, issue) => {
  const generate = vi.fn(async () => Response.json({ choices:[{message:{content}, finish_reason:finish}] }));
  vi.stubGlobal('fetch', withModelDiscovery(generate));
  const [row] = await categorizeTransactions([cafe()], options);
  expect(generate).toHaveBeenCalledTimes(1);
  if (issue) expect(row).toMatchObject({ source:'keyword', classificationIssue:{kind:issue} });
  else expect(row).toMatchObject({source:'ai', category:'dining'});
});

it('delivers the final chat chunk even if saving its usage fails', async () => {
  const data = { choices: [{ delta: { content: 'Answer' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 200, completion_tokens: 3 } };
  const generate = vi.fn(async () => new Response('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n'));
  vi.stubGlobal('fetch', generate);
  using spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Full', 'QuotaExceededError');
  });
  const chunks = [];
  for await (const chunk of createClient('lmstudio').chatStream(options.baseUrl, options.model,
    [{ role: 'user', content: 'Question' }], { responseFormat: 'text', stage: 'chat' })) {
    chunks.push(chunk);
  }
  expect(spy).toHaveBeenCalledWith('settings-storage', expect.any(String));
  expect(chunks.map(chunk => chunk.delta).join('')).toBe('Answer');
  expect(chunks.at(-1)?.done).toBe(true);
  expect(generate).toHaveBeenCalledTimes(1);
});

it.each([1,2])('retains valid results when statistics write %i fails', async failure => {
  setTestContext({ contextLength:16384, provider:'lmstudio', modelId:'test-model' });
  const generate = vi.fn(async () => Response.json({
    choices:[{message:{content:valid},finish_reason:'stop'}],usage:{prompt_tokens:3200,completion_tokens:40},
  }));
  vi.stubGlobal('fetch', withModelDiscovery(generate));
  const write = Storage.prototype.setItem;
  let writes = 0;
  using spy = vi.spyOn(Storage.prototype,'setItem').mockImplementation(function (this:Storage, key, value) {
    if (key === 'settings-storage' && value.includes('categorize') && ++writes === failure)
      throw new DOMException('Full','QuotaExceededError');
    write.call(this,key,value);
  });
  const [result] = await categorizeTransactions([cafe()], options);
  expect(spy).toHaveBeenCalled();
  expect(writes).toBe(2);
  expect(generate).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({source:'ai',category:'dining',confidence:0.95});
});
