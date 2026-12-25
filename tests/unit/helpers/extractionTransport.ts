import { extractionStage, requestPrompt, completionReply } from '../../mocks/llmProtocol';
import { withModelDiscovery } from './modelTransport';

/** Only fetch is replaced. Real adapters, prompt builders, validators and orchestration run. */
export function extractionTransport(rows: Record<string, unknown>[], omitted = false, stages: string[] = []): typeof fetch {
  return withModelDiscovery(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (typeof init?.body !== 'string') throw new Error('Expected a JSON generation body');
    const prompt = requestPrompt(JSON.parse(init.body));
    const stage = extractionStage(prompt); stages.push(stage);
    let value: unknown;
    if (stage === 'typeDetection') value = { statementType: 'bank', confidence: 1 };
    else if (stage === 'summary') value = { statementDate: '2025-11-30', openingBalance: 1000, closingBalance: 700 };
    else if (stage === 'transactions') value = { transactions: rows, ...(omitted ? { _debug: { droppedTransactions: [{ reason: 'unclear amount', rawText: '2025-11-03 Second merchant 200.00' }] } } : {}) };
    else if (stage === 'rewards') value = {};
    else {
      const ids = [...prompt.matchAll(/"id"\s*:\s*"([^"]+)"/g)].map(match => match[1]);
      if (!ids.length) throw new Error('Categorization request has no row IDs');
      value = Object.fromEntries(ids.map(id => [id, { category: 'groceries', transactionSubType: 'purchase', classificationStatus: 'resolved', confidence: 1 }]));
    }
    return Response.json(completionReply('POST', url.pathname, JSON.stringify(value)));
  });
}
