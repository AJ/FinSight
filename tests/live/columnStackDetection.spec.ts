import { describe, it, expect, beforeAll } from 'vitest';
import { isLiveLLMAvailable, getLiveLLMUrl, getLiveLLMModel } from './helpers';
import { processStatement } from '@/lib/parsers/pipeline';

const describeLive = isLiveLLMAvailable() ? describe : describe.skip;

/**
 * Model behavior on the stack-detection output format (spec Part 4.3): the
 * geometry produces a headerless badge column (empty header slot between
 * DATE and DESCRIPTION) and uniform padded cells. The unit/e2e layers prove
 * the format is produced; this proves the real model reads it without
 * mis-mapping — badges discarded, amounts exact. The text below mirrors the
 * extended cc_wrapped.pdf geometry; keep the two in sync.
 */
function buildStatementText(): string {
  const lines = ['DATE & TIME||||TRANSACTION DESCRIPTION||REWARDS||AMOUNT (INR)'];
  for (let n = 1; n <= 10; n++) {
    const badge = n % 5 === 0 ? 'EMI' : '';
    lines.push(
      `${n + 12}/04/2025 00:00||${badge}||SYNTHETIC MERCHANT ${n} GURUGRAM IN REF ${1000 + n} VT25278007500000000${String(n).padStart(4, '0')})||+${n}||${(100 + n + 0.35).toFixed(2)}`,
    );
  }
  return lines.join('\n');
}

describeLive('Column stack detection — live model behavior', () => {
  let url: string;
  let model: string;

  beforeAll(() => {
    url = getLiveLLMUrl();
    model = getLiveLLMModel();
  });

  it('extracts all rows with exact amounts and discards the headerless badge column', async () => {
    const result = await processStatement(buildStatementText(), {
      format: 'pdf',
      defaultCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      fileName: 'synthetic-stacks.pdf',
      statementType: 'credit_card',
      llmConfig: { provider: 'lmstudio', baseUrl: url, model },
    });
    if (!result.success || !result.data) throw new Error(JSON.stringify(result));
    const txns = result.data.transactions;
    expect(txns).toHaveLength(10);
    for (let n = 1; n <= 10; n++) {
      const row = txns.find(t => t.sourceLine === n + 1);
      expect(row, 'source line ' + (n + 1)).toBeDefined();
      expect(row?.amount).toBe(100 + n + 0.35);
      expect(row?.type).toBe('debit');
      expect(row?.description).toContain('SYNTHETIC MERCHANT ' + n + ' ');
      expect(row?.description).toContain('REF ' + (1000 + n));
      expect(row?.description).not.toContain('EMI');
      expect(row?.date).toBeInstanceOf(Date);
      expect(row?.date).toEqual(new Date(2025, 3, n + 12));
    }
  });
});
