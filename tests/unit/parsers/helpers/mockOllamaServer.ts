import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { EXTRACTION_SYSTEM_PROMPT } from '@/lib/llm/prompts';
import { CATEGORIZATION_SYSTEM_PROMPT } from '@/lib/categorization/prompts';
import { extractionStage } from '../../../mocks/llmProtocol';

type MockStatementScenario = 'bank' | 'credit_card';

const RESPONSES = {
  bank: {
    typeDetection: {
      type: 'bank',
      confidence: 0.99,
      reason: 'Bank statement detected',
      bankName: 'Acme Bank',
    },
    summary: {
      statementDate: '2025-10-31',
      statementPeriodStart: '2025-10-01',
      statementPeriodEnd: '2025-10-31',
      openingBalance: 10000,
      closingBalance: 10750,
    },
    transactions: {
      transactions: [
        {
          date: '2025-10-20', sourceDateText: '20/10/2025',
          description: 'Salary Credit',
          sourceLine: 5,
          amount: 1000,
          type: 'credit',
          merchant: null,
        },
        {
          date: '2025-10-21', sourceDateText: '21/10/2025',
          description: 'Coffee Shop',
          sourceLine: 6,
          amount: 250,
          type: 'debit',
          merchant: 'Coffee Shop',
        },
      ],
      _debug: { totalCount: 2, droppedTransactions: [] },
    },
  },
  credit_card: {
    typeDetection: {
      type: 'credit_card',
      confidence: 0.99,
      reason: 'Credit card statement detected',
      bankName: 'Acme Bank',
    },
    summary: {
      statementDate: '2025-10-31',
      statementPeriodStart: '2025-10-01',
      statementPeriodEnd: '2025-10-31',
      paymentDueDate: '2025-11-15',
      totalDue: 2799,
      minimumDue: 280,
      previousBalance: 2000,
      paymentsReceived: 500,
      purchasesAndCharges: 1299,
      cashbackEarned: 0,
    },
    transactions: {
      transactions: [
        {
          date: '2025-10-04', sourceDateText: '04/10/2025',
          description: 'HDFC CARD PAYMENT', merchant: null,
          sourceLine: 8,
          amount: 500,
          reasoning: 'Description contains PAYMENT and card issuer name → credit/bill_payment',
          type: 'credit',
        },
        {
          date: '2025-10-05', sourceDateText: '05/10/2025',
          description: 'AMAZON.IN',
          sourceLine: 9,
          amount: 1299,
          reasoning: 'Merchant purchase with no credit indicators → debit/purchase',
          type: 'debit',
          merchant: 'AMAZON.IN',
        },
      ],
      _debug: { totalCount: 2, droppedTransactions: [] },
    },
  },
} as const;

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];

  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  return Buffer.concat(chunks).toString('utf8');
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

// These particular statements fit one request per stage and contain no rewards.
const stages = ['typeDetection', 'summary', 'transactions'] as const;
const statementFiles = {
  bank: 'bank/basic-bank.rawText.txt',
  credit_card: 'credit-card/basic-cc.rawText.txt',
};

type RowOverride = { date?: string; amount?: number; sourceDateText?: string | null; transactionSubType?: string };

export async function createMockOllamaServer(scenario: MockStatementScenario, firstRow?: RowOverride) {
  const file = await readFile('tests/fixtures/parser/' + statementFiles[scenario], 'utf8');
  const source = file.trim().split(/\r?\n/);
  const prompts: string[] = [];
  const responses = RESPONSES[scenario];
  const rejected: string[] = [];
  let classification: Record<string, unknown> | undefined;

  function reply(body: unknown): string {
    if (!body || typeof body !== 'object' || 'messages' in body ||
        !('prompt' in body) || typeof body.prompt !== 'string' ||
        !('model' in body) || body.model !== 'test-model' ||
        !('system' in body) || !('stream' in body) || body.stream !== false) {
      throw new Error('Expected a non-streaming Ollama test-model request');
    }
    const prompt = body.prompt.replace(/\r\n/g, '\n');
    if (prompts.length === stages.length && classification && body.system === CATEGORIZATION_SYSTEM_PROMPT) {
      const batch: unknown = JSON.parse(prompt.split('Categorize these transactions:')[1].split('Return a JSON object keyed')[0]);
      if (!Array.isArray(batch) || batch.length !== Object.keys(classification).length ||
          !Object.keys(classification).every(id => batch.some(row => row.id === id))) {
        throw new Error('Wrong classification batch');
      }
      prompts.push(prompt);
      return JSON.stringify(classification);
    }
    const stage = extractionStage(prompt);
    if (body.system !== EXTRACTION_SYSTEM_PROMPT || stage !== stages[prompts.length]) {
      throw new Error(`Unexpected stage ${stage} at request ${prompts.length + 1}`);
    }
    const task = prompt.split(/\nINPUT\n|DOCUMENT:\s*\n/)[0];
    if (stage !== 'typeDetection' && !task.toLowerCase().includes(scenario === 'bank' ? 'bank statement' : 'credit card statement')) {
      throw new Error('Wrong statement type');
    }
    // All rows must reach the model. Blank lines still occupy a source line number.
    const lines = prompt.split('\n');
    for (const [index, line] of source.entries()) {
      if (!line) continue;
      const expected = stage === 'transactions' ? `${index + 1}||${line}` : line;
      if (!lines.includes(expected)) throw new Error(`Missing fixture line ${index + 1} in ${stage}`);
    }
    prompts.push(prompt);
    if (stage === 'transactions' && firstRow) {
      const [first, ...rest] = responses.transactions.transactions;
      return JSON.stringify({ ...responses.transactions, transactions: [{ ...first, ...firstRow }, ...rest] });
    }
    return JSON.stringify(responses[stage]);
  }

  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/api/tags') {
      json(res, 200, { models: [{ name: 'test-model' }] });
      return;
    }

    if (req.method === 'POST' && req.url === '/api/show') {
      let request: unknown;
      try { request = JSON.parse(await readBody(req)); } catch { request = null; }
      if (request && typeof request === 'object' && 'name' in request && request.name === 'test-model') {
        json(res, 200, { parameters: 'num_ctx 16384' });
        return;
      }
      rejected.push('Unexpected model discovery request');
      json(res, 422, { error: 'Unknown model' });
      return;
    }

    if (req.method !== 'POST' || req.url !== '/api/generate') {
      rejected.push('Unexpected method or endpoint');
      json(res, 404, { error: 'not found' });
      return;
    }

    try {
      const body: unknown = JSON.parse(await readBody(req));
      json(res, 200, { response: reply(body), done: true, prompt_eval_count: 10, eval_count: 10 });
    } catch (error) {
      rejected.push(String(error));
      json(res, 422, { error: 'Unexpected extraction test request' });
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind mock Ollama server.');
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    prompts, rejected,
    expectClassification(results: Record<string, unknown>) { classification = results; },
    close: async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
