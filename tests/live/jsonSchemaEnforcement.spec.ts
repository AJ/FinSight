/** Live compatibility check of the actual schema-OFF production policy; not proof of decoder enforcement. */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import {
  isLiveLLMAvailable,
  getLiveLLMUrl,
  getLiveLLMModel,
  loadGoldenFixture,
} from './helpers';
import { createClient } from '@/lib/llm/client';
import { ENFORCE_JSON_SCHEMA_ON_WIRE } from '@/lib/llm/types';
import type { LLMProvider } from '@/lib/llm/types';
import {
  TYPE_DETECTION_PROMPT,
  TYPE_DETECTION_SCHEMA,
  CC_TRANSACTIONS_SCHEMA,
} from '@/lib/parsers/prompts';
import { buildTransactionsPrompt } from '@/lib/parsers/extractTransactions';
import { EXTRACTION_SYSTEM_PROMPT } from '@/lib/llm/prompts';
import { normalizeStatementText } from '@/lib/parsers/normalization';
import { parseLLMJsonResponse } from '@/lib/utils/llm-response-parser';

const describeLive = isLiveLLMAvailable() ? describe : describe.skip;

function providerForUrl(url: string): LLMProvider {
  // 11434 = Ollama default; anything else (e.g. 1234) = OpenAI-compatible (LM Studio).
  return url.includes('11434') ? 'ollama' : 'lmstudio';
}

describeLive('Production schema-off wire compatibility against a live LLM', () => {
  let url: string;
  let model: string;
  let provider: LLMProvider;

  afterEach(() => vi.restoreAllMocks());
  beforeAll(() => {
    url = getLiveLLMUrl();
    model = getLiveLLMModel();
    provider = providerForUrl(url);
  });

  it('type detection returns valid data without sending a schema', async () => {
    const text = loadGoldenFixture('bankStatement.txt').slice(0, 1000);
    const prompt = TYPE_DETECTION_PROMPT.replace('{RAW_TEXT}', text);
    const wire = vi.spyOn(globalThis, 'fetch');
    const client = createClient(provider);

    const raw = await client.generate(url, model, prompt, {
      stage: 'type_detection_live',
      temperature: 0,
      responseFormat: 'json',
      responseSchema: TYPE_DETECTION_SCHEMA,
      schemaName: 'statement_type',
      systemPrompt: EXTRACTION_SYSTEM_PROMPT,
    });

    expect(ENFORCE_JSON_SCHEMA_ON_WIRE).toBe(false);
    const requests = wire.mock.calls.filter(([, init]) => typeof init?.body === 'string').map(([, init]) => JSON.parse(String(init!.body)));
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(request).not.toHaveProperty('response_format');
      expect(request).not.toHaveProperty('format');
    }
    const parsed = parseLLMJsonResponse<{ type: string; confidence: number }>(raw);
    expect(['bank', 'credit_card', 'unknown']).toContain(parsed.type);
    expect(Number.isFinite(parsed.confidence)).toBe(true);
    expect(parsed.confidence).toBeGreaterThanOrEqual(0);
    expect(parsed.confidence).toBeLessThanOrEqual(1);
  }, 120_000);

  // Checks usable model output while explicitly proving no schema was sent.
  it('cc extraction returns transaction fields without a schema on the wire', async () => {
    const normalized = normalizeStatementText(loadGoldenFixture('ccStatement.txt'));
    const prompt = buildTransactionsPrompt(normalized.slice(0, 6000), 'credit_card', null);
    const wire = vi.spyOn(globalThis, 'fetch');
    const client = createClient(provider);

    const raw = await client.generate(url, model, prompt, {
      stage: 'cc_transactions_live',
      temperature: 0,
      responseFormat: 'json',
      responseSchema: CC_TRANSACTIONS_SCHEMA,
      schemaName: 'cc_transactions',
      systemPrompt: EXTRACTION_SYSTEM_PROMPT,
    });

    expect(ENFORCE_JSON_SCHEMA_ON_WIRE).toBe(false);
    const requests = wire.mock.calls.filter(([, init]) => typeof init?.body === 'string').map(([, init]) => JSON.parse(String(init!.body)));
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(request).not.toHaveProperty('response_format');
      expect(request).not.toHaveProperty('format');
    }
    const parsed = parseLLMJsonResponse<{ transactions: Array<{ type: string; amount: number; description: string; date: string }> }>(raw);
    expect(Array.isArray(parsed.transactions)).toBe(true);
    expect(parsed.transactions.length).toBeGreaterThan(0);
    for (const t of parsed.transactions) {
      expect(['debit', 'credit']).toContain(t.type);
      expect(Number.isFinite(t.amount)).toBe(true);
      expect(t.description).toMatch(/\S/);
      expect(t.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  }, 600_000);
});
