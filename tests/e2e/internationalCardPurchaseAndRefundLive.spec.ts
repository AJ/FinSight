import { test, expect, type Request } from '@playwright/test';
import { jsPDF } from 'jspdf';
import fs from 'node:fs/promises';
import { uploadFile } from './helpers/e2eHelpers';
import { getLiveLLMConfig, seedLiveLLMSettings } from './helpers/liveTestHelpers';
import { classifyAndConfirm } from './helpers/importContracts';
import { getReviewSessionTransactions, getTransactionsFromStorage } from '../utils/storageHelpers';

test.beforeEach(async ({ context }) => {
  await seedLiveLLMSettings(context, { url: getLiveLLMConfig().url || 'http://localhost:1234' });
});

// The statement bills INR 1,000 for a USD 12 purchase. The separate INR 100
// refund must remain a credit. A correct row count alone misses a swapped amount.
// FIXME(PDF-03): The live model can bill INR 12 even when it also returns
// USD 12 as the original charge. After the extraction fix, verify repeated
// live runs pass through Review, save and reload before removing the known-issue
// label. Keep the test. A connection failure does not reproduce this defect.
test('[Known issue PDF-03] a live card import preserves the billed and original amounts and the refund', async ({ page }, testInfo) => {
  test.setTimeout(180000);
  const file = testInfo.outputPath('card-with-foreign-purchase-and-refund.pdf');
  const pdf = new jsPDF();
  pdf.setFontSize(10);
  const heading = [
    'Credit Card Statement', 'Card issuer: Example Bank', 'Card ending 0001', 'Statement date: 30 November 2025',
    'Payment due date: 20 December 2025', 'Previous balance: 0.00', 'Purchases and charges: 1000.00',
    'Credits and refunds: 100.00', 'Total due: 900.00', 'Minimum due: 90.00',
  ];
  heading.forEach((line, index) => pdf.text(line, 15, 15 + index * 6));
  const columns = [15, 45, 125, 160];
  const lines = [
    ['Date', 'Transaction Description', 'Original Amount', 'Billed Amount (INR)'],
    ['18/11/2025', 'CLOUD HOSTING PURCHASE', 'USD 12.00', '1000.00 Dr'],
    ['19/11/2025', 'GROCERY REFUND', '', '100.00 Cr'],
  ];
  lines.forEach((line, row) => line.forEach((cell, column) => {
    if (cell) pdf.text(cell, columns[column], 80 + row * 8);
  }));
  await fs.writeFile(file, Buffer.from(pdf.output('arraybuffer')));
  // Record even an aborted request. Never include authentication headers.
  const exchanges = new Map<Request, Record<string, unknown>>();
  const reads: Promise<void>[] = [];
  page.on('request', request => {
    const stage = request.headers()['x-extraction-stage'];
    if (request.method() === 'POST' && (stage === 'cc_transactions' || stage === 'cc_summary')) {
      exchanges.set(request, { stage, request: request.postDataJSON(), requestId: request.headers()['x-request-id'] });
    }
  });
  page.on('requestfailed', request => {
    const exchange = exchanges.get(request);
    if (exchange) exchange.failure = request.failure()?.errorText;
  });
  page.on('response', response => {
    const exchange = exchanges.get(response.request());
    if (!exchange) return;
    exchange.status = response.status();
    reads.push(response.text().then(text => {
      try { exchange.reply = JSON.parse(text); } catch { exchange.reply = text; }
    }, error => { exchange.readError = String(error); }));
  });
  try {
    await page.goto('/');
    await uploadFile(page, file, { statementType: 'credit_card' });
    const error = page.getByRole('alert').filter({ hasText: /Error:|Cannot reach LM Studio/ }).first();
    await Promise.race([
      page.waitForURL('**/review', { timeout: 120000 }),
      error.waitFor({ state: 'visible', timeout: 120000 }).then(async () => {
        throw new Error(`Upload failed before Review: ${await error.innerText()}`);
      }),
    ]);
  } finally {
    await Promise.all(reads);
    const file = testInfo.outputPath('synthetic-card-exchanges.json');
    await fs.writeFile(file, JSON.stringify([...exchanges.values()], null, 2));
    await testInfo.attach('synthetic-card-exchanges', { path: file, contentType: 'application/json' });
  }
  expect([...exchanges.values()].map(entry => entry.stage)).toContain('cc_transactions');
  const initial = await getReviewSessionTransactions(page);
  await expect(page.locator('tbody tr')).toHaveCount(2);
  const [purchaseDate, refundDate] = await page.evaluate(() =>
    [18, 19].map(day => new Date(2025, 10, day).toISOString()));
  const purchaseId = initial.find(row => row.description === 'CLOUD HOSTING PURCHASE')?.id;
  const refundId = initial.find(row => row.description === 'GROCERY REFUND')?.id;
  expect(purchaseId).toEqual(expect.any(String));
  expect(refundId).toEqual(expect.any(String));
  expect(purchaseId).not.toBe(refundId);

  // Soft assertions still fail the test, but let us trace a wrong amount
  // through every stage in this isolated browser, including persistence.
  function checkPostings(rows: Record<string, unknown>[], stage: string) {
    expect(rows, stage).toHaveLength(2);
    expect.soft(rows.find(row => row.id === purchaseId), stage).toMatchObject({
      description: 'CLOUD HOSTING PURCHASE', sourceType: 'credit_card', date: purchaseDate, sourceLine: heading.length + 2,
      amount: 1000, type: 'debit', isInternational: true, originalAmount: 12,
      originalCurrency: { code: 'USD' }, localCurrency: { code: 'INR' },
    });
    const refund = rows.find(row => row.id === refundId);
    expect.soft(refund, stage).toMatchObject({
      description: 'GROCERY REFUND', sourceType: 'credit_card', date: refundDate, sourceLine: heading.length + 3,
      amount: 100, type: 'credit', isInternational: false, localCurrency: { code: 'INR' },
    });
    expect.soft(refund?.originalAmount ?? null, stage).toBeNull();
    expect.soft(refund?.originalCurrency ?? null, stage).toBeNull();
  }
  checkPostings(initial, 'Initial Review');
  await expect.soft(page.getByText('12.00 USD', { exact: true })).toBeVisible();
  const saved = await classifyAndConfirm(page, rows => checkPostings(rows, 'After classification'));
  checkPostings(saved, 'Saved transactions');
  await page.reload();
  const reloaded = await getTransactionsFromStorage(page);
  checkPostings(reloaded, 'After reload');
  expect(reloaded).toEqual(saved);
  const statements: unknown = await page.evaluate(() => JSON.parse(localStorage.getItem('credit-card-storage') ?? '{}').state?.statements);
  expect(statements).toMatchObject([{ cardIssuer: 'Example Bank', cardLastFour: '0001', totalDue: 900, minimumDue: 90 }]);
});
