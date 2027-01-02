import { describe, it, expect } from 'vitest';
import { isLiveLLMAvailable, getLiveLLMUrl, getLiveLLMModel } from './helpers';
import { processStatement } from '@/lib/parsers/pipeline';

type Posting = {
  sourceLine?: number;
  date: Date;
  description: string;
  amount: number;
  type: string;
};

// The model may receive one request or several depending on its context.
// The browser suite separately checks that adjacent requests overlap.
function buildStatementText() {
  const lines = ['ACME BANK - ACCOUNT STATEMENT (SYNTHETIC)', ''];
  const rows: Required<Posting>[] = [];
  while (lines.length < 345) {
    if (lines.length % 17 === 0) {
      const n = rows.length + 1;
      const day = String(n + 1).padStart(2, '0');
      const description = `GROCERY STORE ${n} PURCHASE`;
      const amount = 100 + n;
      lines.push(`05/${day}/2025 ${description} ${amount}.00 DEBIT`);
      rows.push({ sourceLine: lines.length, date: new Date(2025, 4, n + 1), description, amount, type: 'debit' });
    } else {
      lines.push(`Narration line ${lines.length} with account summary context text.`);
    }
  }
  return { text: lines.join('\n'), rows };
}

const { text, rows } = buildStatementText();

// A number in the surrounding narration can coincide with a purchase amount.
// Match the complete posting to its printed line, regardless of return order.
function discrepancies(actual: readonly Posting[]) {
  const expected = new Map(rows.map(row => [row.sourceLine, row]));
  const seen = new Set<number>();
  const problems: string[] = [];
  for (const row of actual) {
    const line = row.sourceLine;
    if (line === undefined || !expected.has(line)) {
      problems.push(`Unexpected line ${line} for ${row.description}`);
      continue;
    }
    if (seen.has(line)) problems.push(`Duplicate line ${line}`);
    seen.add(line);
    const printed = expected.get(line)!;
    for (const field of ['description', 'amount', 'type', 'date'] as const) {
      if (row[field].valueOf() !== printed[field].valueOf()) {
        problems.push(`Line ${line} ${field}: expected ${printed[field]}, received ${row[field]}`);
      }
    }
  }
  for (const line of expected.keys()) if (!seen.has(line)) problems.push(`Missing line ${line}`);
  return problems;
}

describe('Bank statement comparison', () => {
  it('checks every purchase even if the model returns them in a different order', () => {
    expect(rows).toHaveLength(20);
    expect(discrepancies([...rows].reverse())).toEqual([]);
    expect(discrepancies(rows.slice(0, 10))).toHaveLength(10);
    expect(discrepancies([...rows, rows[0]])).toEqual(['Duplicate line 18']);
  });

  it('rejects a narration number and exchanged purchase references', () => {
    expect(text.split('\n')[101]).toContain('Narration line 101 ');
    const wrong = discrepancies([{ ...rows[0], sourceLine: 102 }, ...rows.slice(1)]);
    expect(wrong).toEqual(['Unexpected line 102 for GROCERY STORE 1 PURCHASE', 'Missing line 18']);
    const swapped = discrepancies([{ ...rows[0], sourceLine: 35 }, { ...rows[1], sourceLine: 18 }, ...rows.slice(2)]);
    expect(swapped).toContain('Line 35 amount: expected 102, received 101');
    expect(swapped).toContain('Line 18 amount: expected 101, received 102');
  });

  it.each([
    ['amount', { amount: 101.50 }],
    ['description', { description: 'GROCERY STORE 10 PURCHASE' }],
    ['date', { date: new Date(2025, 1, 5) }],
    ['type', { type: 'credit' }],
  ] as const)('rejects an incorrect %s on the right line', (field, change) => {
    expect(discrepancies([{ ...rows[0], ...change }, ...rows.slice(1)]))
      .toEqual([expect.stringContaining(`Line 18 ${field}:`)]);
  });
});

// FIXME(PDF-14): Qwen can append the amount and DEBIT to the description.
// After the prompt review, repeat the live run and remove the label only
// when descriptions match without losing genuine numbers in merchant names.
it.skipIf(!isLiveLLMAvailable())('[Known issue PDF-14] extracts all 20 bank purchases with exact descriptions and source lines', async () => {
  const url = getLiveLLMUrl();
  const result = await processStatement(text, {
    format: 'pdf',
    defaultCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
    fileName: 'row_identity_live.txt',
    statementType: 'bank',
    llmConfig: { provider: url.includes(':11434') ? 'ollama' : 'lmstudio', baseUrl: url, model: getLiveLLMModel() },
  });
  expect(result.errors, result.errors.join(' | ')).toEqual([]);
  expect(result.success).toBe(true);
  expect(discrepancies(result.data?.transactions ?? [])).toEqual([]);
}, 600_000);
