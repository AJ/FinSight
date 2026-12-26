// Opt-in LM Studio diagnostics. Use vitest.config.diagnostics.ts with
// LIVE_LLM_URL and LIVE_LLM_MODEL. The default cases use synthetic data.
// Set LIVE_BUDGET_PDFS=true to include the local statement fixtures.
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getLiveLLMUrl, getLiveLLMModel, isLiveLLMAvailable } from './helpers';
import { estimateRequestBudget, getBudgetContext, getContextWindowInfo, schemaOutputDemand } from '@/lib/llm/contextWindow';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { buildSummaryPrompt } from '@/lib/parsers/extractSummary';
import { BANK_SUMMARY_SCHEMA } from '@/lib/parsers/prompts';
import { runWithRetry } from '@/lib/parsers/retryEngine';
import { validateBankSummary } from '@/lib/verification/validationEngine';
import { processStatement } from '@/lib/parsers/pipeline';

function statement(count: number) {
  return ['TEST BANK SAVINGS ACCOUNT 1234', 'Statement 01/07/2025 - 31/07/2025',
    'Opening balance 50,000.00', 'Date||Narration||Ref||Debit||Credit||Balance',
    ...Array.from({ length: count }, (_, i) =>
      `15/07/2025||UPI PAYMENT MERCHANT ${String(i).padStart(3, '0')}||REF${12000000 + i}||200.00||||${49800 - 200 * i}.00`),
    `Closing balance ${50000 - 200 * count}.00`].join('\n');
}

// Only PDF text acquisition differs in Node. Browser PDF reading and geometry
// are exercised separately by statementImportLive.spec.ts.
async function pdfText(path: string, password?: string) {
  const pdf = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdf.getDocument({ data: new Uint8Array(fs.readFileSync(path)), password });
  try {
    const doc = await task.promise;
    const lines: string[] = [];
    for (let index = 1; index <= doc.numPages; index++) {
      const page = await doc.getPage(index);
      const content = await page.getTextContent();
      for (const item of content.items) {
        if ('str' in item) lines.push(item.str, item.hasEOL ? '\n' : ' ');
      }
      lines.push('\n');
    }
    return lines.join('');
  } finally {
    await task.destroy();
  }
}

describe.skipIf(!isLiveLLMAvailable() || !process.env.LIVE_LLM_MODEL)('production extraction budgets', () => {
  const runtime = () => ({ provider: 'lmstudio' as const, baseUrl: getLiveLLMUrl(), model: getLiveLLMModel() });
  let capacity: number;
  const reports: { stage: string; reserved: number; cap: number; input: number; output: number; finish: string }[] = [];

  beforeEach(async () => {
    reports.length = 0;
    useSettingsStore.setState({ tokenBudgetProfiles: {}, llmModelContextLength: null });
    const info = await getContextWindowInfo(runtime());
    if (!info.contextLength) throw new Error('Load the selected model with a known context length before running diagnostics.');
    capacity = info.contextLength;
    const send = globalThis.fetch;
    // Observe the actual request and a copy of the real response. All model
    // calls, including retries, go through the normal adapter unchanged.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      if (!String(url).endsWith('/v1/chat/completions')) return send(url, options);
      const body = JSON.parse(String(options?.body));
      const headers = new Headers(options?.headers);
      const stage = headers.get('X-Extraction-Stage') ?? 'type_detection';
      const context = getBudgetContext(runtime(), stage, body.temperature, body.top_p, headers.get('X-Import-Run') ?? undefined);
      const budget = estimateRequestBudget({ context, contextLimit: capacity, messages: body.messages,
        output: stage === 'bank_summary' ? schemaOutputDemand(BANK_SUMMARY_SCHEMA) : { kind: 'fixed', tokens: 0 } });
      expect(body.messages.map((m: { role: string }) => m.role)).toEqual(['system', 'user']);
      expect(body.model).toBe(runtime().model);
      expect(body.max_tokens).toBe(budget.maxOutputTokens);
      expect(budget.status).toBe('fits');
      const response = await send(url, options);
      expect(response.ok).toBe(true);
      const { usage, choices } = await response.clone().json();
      reports.push({ stage, reserved: budget.inputReserve, cap: body.max_tokens,
        input: usage.prompt_tokens, output: usage.completion_tokens, finish: choices[0].finish_reason });
      return response;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    console.table(reports);
    for (const report of reports) {
      expect(report.input).toBeGreaterThan(0);
      expect(report.output).toBeGreaterThan(0);
      expect(report.output).toBeLessThanOrEqual(report.cap);
      expect(report.input + report.output).toBeLessThanOrEqual(capacity);
      expect(report.finish).toBe('stop');
    }
  });

  it('can still summarize a long statement after a one-row statement and vice versa', async () => {
    expect(capacity).toBeGreaterThanOrEqual(16384);
    for (const count of [1, 230, 1]) {
      const text = statement(count);
      const result = await runWithRetry(buildSummaryPrompt(text, 'bank'), text, validateBankSummary, {
        llmConfig: runtime(), contextWindowTokens: capacity, stage: 'bank_summary',
        maxRetries: 1, responseSchema: BANK_SUMMARY_SCHEMA, schemaName: 'bank_summary',
      });
      expect(result.errors).toEqual([]);
      expect(result.data?.closingBalance).toBe(50000 - count * 200);
    }
    expect(reports.map(r => r.stage)).toEqual(Array(3).fill('bank_summary'));
    expect(getBudgetContext(runtime(), 'bank_summary').profile?.outputs).toHaveLength(3);
  });

  async function extract(text: string, kind: 'cc' | 'bank') {
    const result = await processStatement(text, { llmConfig: runtime(), format: 'pdf', fileName: 'diagnostic.pdf',
      defaultCurrency: { code: 'INR', name: 'Indian Rupee', symbol: '₹' } });
    expect(result.errors).toEqual([]);
    expect(result.success).toBe(true);
    expect(reports.map(r => r.stage)).toEqual(expect.arrayContaining(['type_detection', kind + '_summary', kind + '_transactions']));
    expect(result.data?.transactions.length).toBeGreaterThan(0);
  }

  it('measures the complete bank extraction including automatic type selection', async () => {
    await extract(statement(2), 'bank');
  });
  it('measures credit card extraction with a separate billed amount', async () => {
    await extract(['TEST BANK CREDIT CARD STATEMENT **** 1234', 'Billing cycle 01 Jul 2025 to 31 Jul 2025',
      'Statement date 31 Jul 2025 Payment due date 20 Aug 2025', 'Credit limit INR 100000 Minimum due INR 50 Total due INR 500',
      'Previous balance INR 0 Purchases INR 500 Payments INR 0', 'Date||Description||Amount INR',
      '15/07/2025||CENTRAL MARKET||500.00 DR'].join('\n'), 'cc');
  });

  for (const [kind, file] of [['cc', 'cc_statement.pdf'], ['bank', 'bank_statement_noisy.pdf']] as const) {
    it.skipIf(process.env.LIVE_BUDGET_PDFS !== 'true' || !fs.existsSync('tests/fixtures/' + file))(
      'measures the optional ' + kind + ' PDF', async () => {
        await extract(await pdfText('tests/fixtures/' + file, kind === 'cc' ? process.env.CC_PDF_PASSWORD : undefined), kind);
      });
  }
});
