import { afterEach, describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import '@/lib/categorization/categories';
import { extractStatementBundleFromRawText } from '@/lib/parsers/extractStatementBundle';
import { attachVerificationToExtractionBundle } from '@/lib/services/statementVerificationService';
import { enrichImportedTransactions } from '@/lib/services/transactionEnrichmentService';
import { applyVerificationReviewReasons } from '@/lib/review/reviewReasons';
import { calendarDateKey } from '@/lib/dateFormatter';
import { makeTransaction } from '../factories';
import { SourceType } from '@/models/SourceType';
import { rolesOf } from '@/lib/analytics/routing';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { CC_TRANSACTIONS_PROMPT, BANK_TRANSACTIONS_PROMPT, BANK_SUMMARY_PROMPT, TYPE_DETECTION_PROMPT } from '@/lib/parsers/prompts';
import { EXTRACTION_SYSTEM_PROMPT } from '@/lib/llm/prompts';
import { extractionStage } from '../../mocks/llmProtocol';
import { createMockOllamaServer } from './helpers/mockOllamaServer';
import bank from '../../fixtures/parser/bank/basic-bank.expected-bundle.json';
import card from '../../fixtures/parser/credit-card/basic-cc.expected-bundle.json';
import bankCheck from '../../fixtures/parser/bank/basic-bank.expected-verification.json';
import cardCheck from '../../fixtures/parser/credit-card/basic-cc.expected-verification.json';

const settings = useSettingsStore.getState();
afterEach(() => useSettingsStore.setState(settings, true));

const fixtures = [
  { kind: 'bank', name: 'basic-bank', expected: bank, check: bankCheck, heading: 'Opening Balance' },
  { kind: 'credit_card', name: 'basic-cc', expected: card, check: cardCheck, heading: 'Total Due' },
] as const;

type Server = Awaited<ReturnType<typeof createMockOllamaServer>>;
type Variant = Parameters<typeof createMockOllamaServer>[1];
const runtime = (server: Server) => ({ provider: 'ollama' as const, baseUrl: server.baseUrl, model: 'test-model' });

async function extract(fixture: typeof fixtures[number], server: Server) {
  const folder = fixture.kind === 'bank' ? 'bank' : 'credit-card';
  const rawText = await readFile(`tests/fixtures/parser/${folder}/${fixture.name}.rawText.txt`, 'utf8');
  const bundle = await extractStatementBundleFromRawText({
    rawText, fileName: fixture.name + '.pdf', format: 'pdf', llmConfig: runtime(server),
    defaultCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
  });
  expect(server.rejected).toEqual([]);
  expect(server.prompts.map(extractionStage)).toEqual(['typeDetection', 'summary', 'transactions']);
  expect(bundle).not.toHaveProperty('verificationReport');
  return bundle;
}

describe.each(fixtures)('$kind statement extraction', fixture => {
  it('checks every posting against its printed row separately from reconciliation', async ({ onTestFinished }) => {
    const server = await createMockOllamaServer(fixture.kind);
    onTestFinished(server.close);
    const bundle = await extract(fixture, server);
    const expected = fixture.expected;
    expect(bundle.statementType).toBe(expected.statementType);
    expect(bundle.statementSummary).toMatchObject(expected.summary);
    expect(bundle.verificationInputs?.kind).toBe(expected.verificationKind);
    expect(bundle.rawText).toContain(fixture.heading);
    expect(bundle.transactions).toHaveLength(expected.transactionCount);
    expect(bundle.sourceMetadata?.extractionFailures).toEqual([]);
    const report = attachVerificationToExtractionBundle(bundle).verificationReport;
    if (!report) throw new Error('Expected verification of the extracted statement');
    expect(report.reconciliation.passed).toBe(fixture.check.reconciliationPassed);
    expect(report.rejected).toEqual([]);
    expect(report.verified).toHaveLength(expected.transactionCount);
    for (const [index, { date, ...fields }] of expected.transactions.entries()) {
      const row = bundle.transactions[index];
      expect(row).toMatchObject(fields);
      expect(calendarDateKey(row.date)).toBe(date);
      expect(row.reviewReasons).toContain('subtype_inferred');
      expect(report.verified.find(item => item.id === row.id)?.verification).toMatchObject({
        amountMatched: true, dateMatched: true, descriptionMatched: true, lineMatched: true,
      });
    }
    if (fixture.kind === 'credit_card') {
      expect(report.ccAggregate?.transactionSums).toMatchObject({ totalDebits: 1299, totalCredits: 500, passed: true });
    }
  });

  const failures: [string, Variant, string, boolean][] = [
    ['missing printed date', { sourceDateText: undefined }, 'date_interpretation_uncertain', true],
    ['wrong calendar day', { date: '2025-10-30' }, fixture.kind === 'bank' ? 'date_unchecked' : 'date_mismatch', true],
    ['incorrect credit amount', { amount: 777 }, 'low_confidence', false],
  ];
  it.each(failures)('keeps the row and flags a %s in Review', async (_, override, flag, balanced) => {
    const server = await createMockOllamaServer(fixture.kind, override);
    try {
      const data = attachVerificationToExtractionBundle(await extract(fixture, server));
      const report = data.verificationReport;
      expect(report?.reconciliation.passed).toBe(balanced);
      expect(report?.rejected.map(row => row.id)).toEqual([data.transactions[0].id]);
      expect(report?.verified.map(row => row.id)).toEqual([data.transactions[1].id]);
      const reviewed = applyVerificationReviewReasons(data.transactions, report, data);
      expect(reviewed).toHaveLength(2);
      expect(reviewed[0].reviewReasons).toContain(flag);
      expect(reviewed[1].reviewReasons).not.toContain(flag);
      if (!balanced) expect(report?.rejected[0].verification.amountMatched).toBe(false);
    } finally { await server.close(); }
  });
});

const resolved = (transactionSubType: string, category: string) =>
  ({ classificationStatus: 'resolved', transactionSubType, category, confidence: 0.99 });

it('keeps extraction hints provisional until the classifier identifies a card payment', async ({ onTestFinished }) => {
  const server = await createMockOllamaServer('credit_card', { transactionSubType: 'refund' });
  onTestFinished(server.close);
  const bundle = await extract(fixtures[1], server);
  const [payment, purchase] = bundle.transactions;
  expect(payment.reviewReasons).toContain('subtype_inferred');
  expect(payment.transactionSubType).toBe('income');
  expect(rolesOf(payment)).toEqual([]);
  server.expectClassification({ [payment.id]: resolved('debt', 'cc_bill_payment'),
    [purchase.id]: resolved('purchase', 'shopping') });
  const classified = await enrichImportedTransactions(bundle.transactions, { ...runtime(server), statementType: 'credit_card' });
  expect(server.rejected).toEqual([]);
  expect(server.prompts).toHaveLength(4);
  expect(classified[0]).toMatchObject({ transactionSubType: 'debt', category: { id: 'cc_bill_payment' } });
  expect(classified[0].reviewReasons).not.toContain('subtype_inferred');
  expect(rolesOf(classified[0])).toEqual(['cardPayment']);
  expect(classified[1]).toMatchObject({ transactionSubType: 'purchase', category: { id: 'shopping' } });
  const report = attachVerificationToExtractionBundle({ ...bundle, transactions: classified }).verificationReport;
  expect(report?.ccAggregate?.transactionSums).toMatchObject({ totalPayments: 500, passed: true });
});

it('distinguishes payments, refunds and cashback without relying on an issuer list', async ({ onTestFinished }) => {
  const server = await createMockOllamaServer('credit_card');
  onTestFinished(server.close);
  const { transactions } = await extract(fixtures[1], server);
  const credit = (description: string, amount: number) => makeTransaction({
    description, amount, type: 'credit', sourceType: SourceType.CreditCard, date: '2025-10-07',
  });
  const rows = [...transactions, credit('Coastal CU settlement received', 600),
    credit('Accessory Store purchase returned', 250), credit('Cashback reward', 15)];
  const results = [resolved('debt', 'cc_bill_payment'), resolved('purchase', 'shopping'),
    resolved('debt', 'cc_bill_payment'), resolved('refund', 'shopping'), resolved('rewards', 'cashback')];
  server.expectClassification(Object.fromEntries(rows.map((row, i) => [row.id, results[i]])));
  const classified = await enrichImportedTransactions(rows, { ...runtime(server), statementType: 'credit_card' });
  expect(server.rejected).toEqual([]);
  expect(server.prompts).toHaveLength(4);
  expect(classified.map(row => row.id)).toEqual(rows.map(row => row.id));
  expect(classified.map(rolesOf)).toEqual([['cardPayment'], ['spend'], ['cardPayment'], ['spendOffset'], ['cardCashback']]);
});

it('rejects wrong model, envelope, statement, task and repeated calls without consuming the next response', async ({ onTestFinished }) => {
  const server = await createMockOllamaServer('bank');
  onTestFinished(server.close);
  const source = await readFile('tests/fixtures/parser/bank/basic-bank.rawText.txt', 'utf8');
  const body = { model: 'test-model', prompt: TYPE_DETECTION_PROMPT.replace('{RAW_TEXT}', source),
    system: EXTRACTION_SYSTEM_PROMPT, stream: false };
  const post = async (request: unknown) => (await fetch(server.baseUrl + '/api/generate',
    { method: 'POST', body: JSON.stringify(request) })).status;
  for (const bad of [{ ...body, model: 'different' }, { ...body, stream: true },
    { ...body, prompt: undefined, messages: [{ role: 'user', content: body.prompt }] },
    { ...body, prompt: body.prompt.replace('COFFEE SHOP', 'UNRELATED') },
    { ...body, prompt: BANK_SUMMARY_PROMPT.replace('{RAW_TEXT}', source) }]) {
    expect(await post(bad)).toBe(422);
  }
  expect(await post(body)).toBe(200);
  expect(await post(body)).toBe(422);
  expect(await post({ ...body, prompt: BANK_SUMMARY_PROMPT.replace('{RAW_TEXT}', source) })).toBe(200);
  const numbered = source.trim().split(/\r?\n/).map((line, i) => `${i + 1}||${line}`).join('\n');
  const correct = BANK_TRANSACTIONS_PROMPT.replace('{RAW_TEXT}', numbered);
  expect(await post({ ...body, prompt: CC_TRANSACTIONS_PROMPT.replace('{RAW_TEXT}', numbered) })).toBe(422);
  expect(await post({ ...body, prompt: correct.replace('5||20/10', '8||20/10') })).toBe(422);
  expect(await post({ ...body, prompt: correct })).toBe(200);
  expect(server.prompts).toHaveLength(3);
});
