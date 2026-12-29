import { test, expect, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { jsPDF } from 'jspdf';
import { TransactionType } from '@/models/TransactionType';
import { setupTestContext, uploadFile, waitForUploadCompletion } from './helpers/e2eHelpers';
import { getReviewSession, seedLiveLLMSettings, skipIfNoLiveLLM } from './helpers/liveTestHelpers';
import { getTransactionsFromStorage } from '../utils/storageHelpers';
import { bankRow, seedLedger } from './helpers/uiFixtures';
import { classifyAndConfirm } from './helpers/importContracts';

const fixture = path.resolve('tests/fixtures/password-protected-bank-statement.pdf');
const fixturePassword = 'a17-secret';
const fixtureHash = createHash('sha256').update(readFileSync(fixture)).digest('hex');
const savedPostings = [
  bankRow({ id: 'cafe', date: '2025-10-03T12:00:00.000Z', description: 'RIVER CAFE MORNING ORDER', amount: 10, sourceFileHash: fixtureHash }),
  bankRow({ id: 'salary', date: '2025-10-04T12:00:00.000Z', description: 'SALARY CREDIT ACME', amount: 200,
    type: TransactionType.Credit, transactionSubType: 'income', category: 'income', sourceFileHash: fixtureHash }),
  bankRow({ id: 'market', date: '2025-10-05T12:00:00.000Z', description: 'MARKET PURCHASE WRAPPED-REF-0525', amount: 20, sourceFileHash: fixtureHash }),
];

async function openDuplicatePassword(page: Page) {
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  await page.locator('#file-upload').setInputFiles(fixture);
  const duplicate = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Duplicate Statement Detected' }) });
  await duplicate.getByRole('button', { name: 'Import Anyway', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Password Required' })).toBeVisible();
}

function isGeneration(url: string, method: string) {
  return method === 'POST' && new URL(url).pathname.endsWith('/v1/chat/completions');
}

test.describe.configure({ mode: 'default' });

for (const firstAttempt of ['correct', 'wrong'] as const) {
  test(`encrypted bank PDF preserves all postings when the first password is ${firstAttempt}`, async ({ context, page }) => {
    skipIfNoLiveLLM();
    test.setTimeout(360000);
    await seedLiveLLMSettings(context);
    let requests = 0;
    const generationStatuses: number[] = [];
    page.on('request', request => {
      if (isGeneration(request.url(), request.method())) requests++;
    });
    page.on('response', response => {
      if (isGeneration(response.url(), response.request().method())) generationStatuses.push(response.status());
    });

    await page.goto('/');
    await uploadFile(page, fixture, { statementType: 'bank' });
    const password = page.locator('#pdf-password');
    const unlock = page.getByRole('button', { name: 'Unlock & Parse', exact: true });
    await expect(page.getByRole('dialog', { name: 'Password Required' })).toBeVisible();
    expect(requests).toBe(0);

    if (firstAttempt === 'wrong') {
      await password.fill('wrong-password');
      await unlock.click();
      await expect(page.getByText('Incorrect password. 2 attempts remaining.', { exact: true })).toBeVisible();
      expect(requests).toBe(0);
      expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
      expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
    }

    await password.fill(fixturePassword);
    await unlock.click();
    await waitForUploadCompletion(page, 300000);
    await expect(password).toHaveCount(0);
    expect(generationStatuses).toContain(200);

    const review = await getReviewSession(page);
    expect(review?.statementType).toBe('bank');
    expect(review?.transactions).toHaveLength(3);
    const rows = review?.transactions ?? [];
    const postings = await page.evaluate(rows => rows.map(row => {
      const date = new Date(String(row.date));
      const day = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
      return [day, row.amount, row.type, row.sourceType];
    }).sort(), rows);
    expect(postings).toEqual([
      ['2025-10-03', 10, 'debit', 'bank'],
      ['2025-10-04', 200, 'credit', 'bank'],
      ['2025-10-05', 20, 'debit', 'bank'],
    ]);
    expect(rows.find(row => row.amount === 10)?.description).toContain('RIVER CAFE MORNING ORDER');
    expect(rows.find(row => row.amount === 200)?.description).toContain('SALARY CREDIT ACME');
    expect(rows.find(row => row.amount === 20)?.description).toMatch(/MARKET PURCHASE[\s\S]*WRAPPED-REF-0525/);
    await expect(page.locator('tbody tr')).toHaveCount(3);
    await expect(page.getByText('Extraction incomplete', { exact: true })).toHaveCount(0);
    expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
  });
}

test('exhausting encrypted PDF retries preserves the ledger and starts the next upload with a fresh password prompt', async ({ context, page }) => {
  await setupTestContext(context);
  await context.route('**/v1/models', route => route.fulfill({ json: { data: [{ id: 'test-model' }] } }));
  await context.route('**/v1/chat/completions', route => route.abort());
  await seedLedger(context, [bankRow()]);
  let requests = 0;
  page.on('request', request => {
    if (isGeneration(request.url(), request.method())) requests++;
  });
  await page.goto('/');
  const original = await getTransactionsFromStorage(page);
  expect(original).toHaveLength(1);
  await uploadFile(page, fixture, { statementType: 'bank' });
  const password = page.locator('#pdf-password');
  const unlock = page.getByRole('button', { name: 'Unlock & Parse', exact: true });
  for (const remaining of [2, 1, 0]) {
    await password.fill('wrong-password');
    await unlock.click();
    if (remaining > 0) {
      await expect(page.getByText(`Incorrect password. ${remaining} ${remaining === 1 ? 'attempt' : 'attempts'} remaining.`, { exact: true })).toBeVisible();
    }
  }
  await expect(page.getByText('Error: Too many failed password attempts. Please try uploading again.', { exact: true })).toBeVisible();
  await expect(password).toHaveCount(0);
  expect(requests).toBe(0);
  expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
  expect(await getTransactionsFromStorage(page)).toEqual(original);

  await page.locator('#file-upload').setInputFiles(fixture);
  await page.locator('#bank-statement').click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  const freshPassword = page.getByRole('dialog', { name: 'Password Required' });
  await expect(freshPassword).toBeVisible();
  await expect(password).toHaveValue('');
  await expect(unlock).toBeDisabled();
  await freshPassword.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(freshPassword).toHaveCount(0);
  expect(requests).toBe(0);
  expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
  expect(await getTransactionsFromStorage(page)).toEqual(original);
});

for (const action of ['Cancel', 'Close', 'Escape'] as const) {
  test(`password ${action} abandons the duplicate and leaves a different PDF with a fresh password prompt`, async ({ context, page }) => {
    await setupTestContext(context);
    await context.route('**/v1/models', route => route.fulfill({ json: { data: [{ id: 'test-model' }] } }));
    await context.route('**/v1/chat/completions', route => route.abort());
    await seedLedger(context, savedPostings);
    const generationRequests: string[] = [];
    page.on('request', request => {
      if (isGeneration(request.url(), request.method())) generationRequests.push(request.url());
    });
    const otherPdf = new jsPDF({ encryption: { userPassword: 'different-test-password', ownerPassword: 'fixture-owner', userPermissions: ['print'] } });
    otherPdf.text('Synthetic second bank statement', 15, 15);
    await page.goto('/');
    const original = await getTransactionsFromStorage(page);
    expect(original).toHaveLength(3);

    await openDuplicatePassword(page);
    const password = page.locator('#pdf-password');
    await password.fill('wrong-password');
    await page.getByRole('button', { name: 'Unlock & Parse', exact: true }).click();
    const incorrect = page.getByRole('dialog', { name: 'Incorrect Password', exact: true });
    await expect(incorrect.getByText('Incorrect password. 2 attempts remaining.', { exact: true })).toBeVisible();
    if (action === 'Escape') await page.keyboard.press('Escape');
    else await incorrect.getByRole('button', { name: action, exact: true }).click();
    await expect(incorrect).toHaveCount(0);

    await page.locator('#file-upload').setInputFiles({
      name: 'second-encrypted-bank.pdf', mimeType: 'application/pdf', buffer: Buffer.from(otherPdf.output('arraybuffer')),
    });
    await page.locator('#bank-statement').click();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    const fresh = page.getByRole('dialog', { name: 'Password Required', exact: true });
    await expect(fresh).toBeVisible();
    await expect(password).toHaveValue('');
    await expect(fresh.getByRole('button', { name: 'Unlock & Parse', exact: true })).toBeDisabled();
    await fresh.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(fresh).toHaveCount(0);
    expect(generationRequests).toEqual([]);
    expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
    expect(await getTransactionsFromStorage(page)).toEqual(original);
  });
}

test('Import Anyway survives a wrong PDF password and adds the exact second copy after unlock', async ({ context, page }) => {
  skipIfNoLiveLLM();
  test.setTimeout(360000);
  await seedLiveLLMSettings(context);
  await seedLedger(context, savedPostings);
  await page.goto('/');
  const original = await getTransactionsFromStorage(page);
  await openDuplicatePassword(page);
  const password = page.locator('#pdf-password');
  const unlock = page.getByRole('button', { name: 'Unlock & Parse', exact: true });
  await password.fill('wrong-password');
  await unlock.click();
  await expect(page.getByText('Incorrect password. 2 attempts remaining.', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
  expect(await getTransactionsFromStorage(page)).toEqual(original);

  const generated = page.waitForResponse(response => response.ok() && isGeneration(response.url(), response.request().method()), { timeout: 180000 });
  await password.fill(fixturePassword);
  await unlock.click();
  await generated;
  await waitForUploadCompletion(page, 300000);
  const review = await getReviewSession(page);
  expect(review?.statementType).toBe('bank');
  expect(review?.transactions).toHaveLength(3);
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('review-session-v1') || '{}').sourceMetadata))
    .toMatchObject({ sourceFileHash: fixtureHash, isDuplicateImport: true });
  expect(await getTransactionsFromStorage(page)).toEqual(original);

  await classifyAndConfirm(page);
  await page.reload();
  const saved = await getTransactionsFromStorage(page);
  const originalIds = new Set(original.map(row => row.id));
  const postedValues = (rows: Record<string, unknown>[]) => page.evaluate(entries => entries.map(row => {
    const date = new Date(String(row.date));
    const currency = row.localCurrency;
    const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()];
    return [day, row.description, row.amount, row.type, row.sourceFileHash, row.sourceType,
      currency && typeof currency === 'object' && 'code' in currency ? currency.code : null];
  }).sort(), rows);
  const expected = [
    [[2025, 10, 3], 'RIVER CAFE MORNING ORDER', 10, 'debit', fixtureHash, 'bank', 'INR'],
    [[2025, 10, 4], 'SALARY CREDIT ACME', 200, 'credit', fixtureHash, 'bank', 'INR'],
    [[2025, 10, 5], 'MARKET PURCHASE WRAPPED-REF-0525', 20, 'debit', fixtureHash, 'bank', 'INR'],
  ];
  expect(saved).toHaveLength(6);
  expect(new Set(saved.map(row => row.id)).size).toBe(6);
  expect(await postedValues(saved.filter(row => originalIds.has(row.id)))).toEqual(expected);
  expect(await postedValues(saved.filter(row => !originalIds.has(row.id)))).toEqual(expected);
  expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
});

for (const retry of [false, true]) {
  test(`encrypted credit card preserves the statement and purchase ${retry ? 'after a retry' : 'on first unlock'}`, async ({ page, context }) => {
    skipIfNoLiveLLM();
    test.setTimeout(360000);
    await seedLiveLLMSettings(context);
    const secret = '  statement pass  ';
    const pdf = new jsPDF({ encryption: { userPassword: secret, ownerPassword: 'fixture-owner', userPermissions: ['print'] } });
    pdf.setFontSize(10);
    [
      'Example Bank Credit Card Statement', 'Card issuer: Example Bank',
      'Card ending 0001   Cardholder: TEST USER',
      'Statement date: 30 November 2025', 'Statement period: 1 November 2025 to 30 November 2025',
      'Payment due date: 20 December 2025', 'Previous balance: 0.00   Payments received: 0.00',
      'Purchases and charges: 100.00   Total due: 100.00', 'Minimum due: 10.00   Credit limit: 1000.00',
      'Date                 Transaction Description                         Amount INR',
      '19/11/2025      GROCERY PURCHASE                                100.00',
    ].forEach((line, index) => pdf.text(line, 15, 15 + 8 * index));
    const requests: string[] = [];
    page.on('request', request => {
      if (isGeneration(request.url(), request.method())) requests.push(request.postData() ?? '');
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Upload', exact: true }).click();
    const buffer = Buffer.from(pdf.output('arraybuffer'));
    const sourceFileHash = createHash('sha256').update(buffer).digest('hex');
    await page.locator('#file-upload').setInputFiles({ name: 'card.pdf', mimeType: 'application/pdf', buffer });
    await page.locator('#cc-statement').click();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    const input = page.locator('#pdf-password');
    await expect(input).toBeVisible();
    if (retry) {
      await input.fill(secret.trim());
      await input.press('Enter');
      await expect(page.getByText(/2 attempts remaining/)).toBeVisible();
      await expect(input).toHaveValue('');
    }
    expect(requests).toHaveLength(0);
    await input.fill(secret);
    await input.press('Enter');
    await waitForUploadCompletion(page, 300000);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.join('')).not.toContain(secret.trim());
    const review = await getReviewSession(page);
    expect(review?.statementType).toBe('credit_card');
    const card = { cardIssuer: 'Example Bank', cardLastFour: '0001' };
    expect(review?.statementSummary).toMatchObject({ ...card, totalDue: 100 });
    const purchase = { description: 'GROCERY PURCHASE', type: 'debit', amount: 100,
      sourceType: 'credit_card', localCurrency: { code: 'INR' },
      date: await page.evaluate(() => new Date(2025, 10, 19).toISOString()) };
    expect(review?.transactions).toMatchObject([purchase]);
    await classifyAndConfirm(page);
    await page.reload();
    const saved = await getTransactionsFromStorage(page);
    const statements: unknown = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('credit-card-storage') || '{}').state?.statements);
    // The ledger records the source hash and card details. Statement IDs
    // are generated separately when the summary is saved.
    expect(statements).toMatchObject([{ id: expect.any(String), fileName: 'card.pdf', ...card, totalDue: 100 }]);
    expect(saved).toMatchObject([{ ...purchase, ...card, sourceFileHash, id: review?.transactions[0].id }]);
  });
}
