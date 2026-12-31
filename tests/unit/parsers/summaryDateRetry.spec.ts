import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { processStatement } from '@/lib/parsers/pipeline';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { setTestContext, withModelDiscovery } from '../helpers/modelTransport';

const initial = useSettingsStore.getState();
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 9, 22, 12));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  useSettingsStore.setState(initial, true);
});

const cases = (['lmstudio', 'ollama'] as const).flatMap(provider =>
  (['bank', 'credit_card'] as const).map(source => ({ provider, source })));

async function extract({ provider, source }: typeof cases[number], dates: string[], field = 'statementDate') {
  setTestContext({ provider, modelId: 'test-model', contextLength: 16384 });
  const stages: string[] = [];
  const requests: string[] = [];
  const card = source === 'credit_card';
  vi.stubGlobal('fetch', withModelDiscovery(async (_url, init) => {
    const stage = new Headers(init?.headers).get('X-Extraction-Stage') ?? 'unknown';
    stages.push(stage);
    const date = dates[requests.length] ?? dates[dates.length - 1];
    requests.push(String(init?.body));
    const content = JSON.stringify(stage.endsWith('_summary')
      ? { statementDate: '2026-10-22', [field]: date, ...(card
        ? { totalDue: 25, previousBalance: 0, paymentDueDate: '2026-11-10', cardLastFour: '0001' }
        : { openingBalance: 100, closingBalance: 75 }) }
      : { transactions: [{ sourceLine: 2, date: '2026-10-20', amount: 25, type: 'debit', description: 'CITY CAFE' }] });
    return Response.json(provider === 'ollama' ? { response: content, done: true, done_reason: 'stop' }
      : { choices: [{ message: { content }, finish_reason: 'stop' }] });
  }));
  const heading = card ? 'Card 0001 Total due 25 Due 10/11/2026' : 'Opening 100 Closing 75 as of 21/10/2026';
  const result = await processStatement(heading + '\n20/10/2026 CITY CAFE 25\nStatement date 22/10/2026', {
    format: 'pdf', statementType: source, fileName: 'october.pdf',
    defaultCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
    llmConfig: { provider, baseUrl: useSettingsStore.getState().llmServerUrl, model: 'test-model' },
  });
  return { result, stages, requests };
}

it.each(cases)('corrects a future $source statement date through $provider before extracting rows', async scenario => {
  const { result, stages, requests } = await extract(scenario, ['2099-01-01', '2026-10-22']);
  const card = scenario.source === 'credit_card';
  const stage = card ? 'cc_summary' : 'bank_summary';
  expect(stages).toEqual([stage, stage, card ? 'cc_transactions' : 'bank_transactions']);
  expect(requests[1]).toContain('CITY CAFE');
  expect(requests[1]).toContain('cannot be after today');
  expect(requests[1]).toContain('2099-01-01');
  expect(result.success).toBe(true);
  expect(result.data?.statementSummary).toMatchObject({
    statementDate: '2026-10-22', ...(card ? { paymentDueDate: '2026-11-10' } : {}),
  });
  expect(result.data?.transactions).toHaveLength(1);
});

it.each(cases)('stops after three invalid $source summaries through $provider without extracting rows', async scenario => {
  const { result, stages } = await extract(scenario, ['2099-01-01']);
  expect(result.success).toBe(false);
  expect(result.data).toBeNull();
  expect(result.errors.join(' ')).toContain('cannot be after today');
  expect(stages).toEqual(Array(3).fill(scenario.source === 'bank' ? 'bank_summary' : 'cc_summary'));
});

it('retries a future closing date independently of a valid statement date', async () => {
  const { result, requests, stages } = await extract({ provider: 'lmstudio', source: 'bank' },
    ['2099-01-01', '2099-01-02', '2026-10-21'], 'closingBalanceDate');
  expect(stages).toEqual(['bank_summary', 'bank_summary', 'bank_summary', 'bank_transactions']);
  expect(requests[1]).toContain('summary.closingBalanceDate');
  expect(requests[2]).toContain('2099-01-02');
  expect(result.data?.statementSummary).toMatchObject({ statementDate: '2026-10-22', closingBalanceDate: '2026-10-21' });
});
