import { test, expect, type Page } from '@playwright/test';
import * as XLSX from 'xlsx';
import path from 'node:path';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { setupTestContext, uploadFile, waitForUploadCompletion, mockCategorizationAPI } from './helpers/e2eHelpers';
import { seedLedger, bankRow } from './helpers/uiFixtures';
import { getReviewSessionTransactions, getTransactionsFromStorage } from '../utils/storageHelpers';
import { mockLLMResponse } from '../mocks/llmMocker';
import { classifyAndConfirm, expectReviewRows } from './helpers/importContracts';
declare global { interface Window { recordSuccess(message: string): void; a17HashEntered?: boolean; a17ReleaseHash?: () => void } }
const fixture = path.resolve('tests/fixtures/password-protected-bank-statement.pdf');
const plainPdf = path.resolve('tests/fixtures/import-bank-statement.pdf');
const replacementCsv = path.resolve('tests/fixtures/duplicate-bank-import.csv');
const replacementRows = [['GROCERY PURCHASE', 12.5, 'debit'], ['SALARY RECEIVED', 200, 'credit']] as const;

// Observe the real development logger. Ignore sensitive diagnostics and other
// components, but keep the order and payload of every upload outcome.
function captureUploadEvents(page: Page) {
  const events: Promise<unknown>[] = [];
  page.on('console', message => {
    const match = message.text().match(/\[components\/upload\/FileProcessor\.tsx:(\w+)\] (File checked for previous imports|File processing cancelled|File check failed|File extraction failed|Extraction finished; opening Review|Partial extraction; opening Review)\b/);
    if (!match) return;
    const details = message.args().at(-1);
    if (!details) throw new Error('Missing upload log details');
    events.push(details.jsonValue().then(data => [message.type(), match[1], match[2], data]));
  });
  return () => Promise.all(events);
}

const checked = ['log', 'handleFileSelect', 'File checked for previous imports',
  { alreadyImported: false, elapsedMilliseconds: expect.any(Number) }];
const extracted = [
  { date: '2025-10-03', description: 'RIVER CAFE MORNING ORDER', amount: 10, type: 'debit' },
  { date: '2025-10-04', description: 'SALARY CREDIT ACME', amount: 200, type: 'credit' },
  { date: '2025-10-05', description: 'MARKET PURCHASE WRAPPED-REF-0525', sourceMarker: 'MARKET PURCHASE', amount: 20, type: 'debit' },
];
test.beforeEach(async ({ context, page }) => { await setupTestContext(context); await mockCategorizationAPI(context); await mockLLMResponse(page, 'valid_transactions', { statementType: 'bank', transactions: extracted, contextLength: 16384 }); });
async function unlock(page: Page, password: string) {
  await page.locator('#pdf-password').fill(password);
  await page.getByRole('button', { name: 'Unlock & Parse', exact: true }).click();
}
async function selectAgain(page: Page, file: string) {
  await page.locator('#file-upload').setInputFiles(file);
}
async function continueAsBank(page: Page) {
  await page.locator('#bank-statement').click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
}
async function seedDuplicate(context: Parameters<typeof seedLedger>[0], file = fixture) {
  const hash = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  await seedLedger(context, [bankRow({ id: 'earlier-import', description: 'Earlier accepted transaction', sourceFileHash: hash })]);
}
async function beginDuplicate(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  await selectAgain(page, fixture);
  await expect(page.getByText('Duplicate Statement Detected', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Import Anyway', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Password Required' })).toBeVisible();
}
test('real encrypted PDF: wrong then correct password retains duplicate permission and exact source hash through commit', async ({ context, page }) => {
  await seedDuplicate(context); await beginDuplicate(page);
  await unlock(page, 'wrong');
  await expect(page.getByRole('dialog', { name: 'Incorrect Password' })).toBeVisible();
  await unlock(page, 'a17-secret'); await waitForUploadCompletion(page);
  const session = await page.evaluate(() => JSON.parse(sessionStorage.getItem('review-session-v1') || '{}'));
  expect(session.sourceMetadata?.isDuplicateImport).toBe(true);
  const hash = createHash('sha256').update(fs.readFileSync(fixture)).digest('hex');
  expect(session.sourceMetadata.sourceFileHash).toBe(hash);
  await expectReviewRows(page, extracted.map(row => [row.description, row.amount, row.type]), 'bank');
  await classifyAndConfirm(page);
  const saved = await getTransactionsFromStorage(page);
  expect(saved).toHaveLength(4);
  expect(saved.every(row => row.sourceFileHash === hash)).toBe(true);
});
for (const action of ['Cancel', 'Escape', 'Close'] as const) {
  test(`password ${action} abandons duplicate permission before a fresh unencrypted import`, async ({ context, page }) => {
    await seedDuplicate(context); await beginDuplicate(page);
    const password = page.getByRole('dialog', { name: 'Password Required' });
    if (action === 'Escape') await page.keyboard.press('Escape');
    else await password.getByRole('button', { name: action, exact: true }).click();
    await expect(password).toHaveCount(0);
    expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
    await selectAgain(page, path.resolve('tests/fixtures/import-bank-statement.pdf'));
    await page.locator('#bank-statement').click(); await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await waitForUploadCompletion(page);
    const session = await page.evaluate(() => JSON.parse(sessionStorage.getItem('review-session-v1') || '{}'));
    expect(session.sourceMetadata?.isDuplicateImport ?? false).toBe(false);
    expect((await getTransactionsFromStorage(page)).map(row => row.id)).toEqual(['earlier-import']);
  });
}
test('three incorrect passwords exhaust retries without publishing, and a new file starts without stale permission', async ({ context, page }) => {
  await seedDuplicate(context); await beginDuplicate(page);
  for (let index = 0; index < 3; index++) {
    await unlock(page, 'wrong-' + index);
    if (index < 2) await expect(page.getByText(`Incorrect password. ${2 - index} attempt${index === 0 ? 's' : ''} remaining.`, { exact: true })).toBeVisible();
  }
  await expect(page.getByText(/Too many failed password attempts/)).toBeVisible();
  await expect(page.locator('#pdf-password')).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
  await selectAgain(page, path.resolve('tests/fixtures/import-bank-statement.pdf'));
  await page.locator('#bank-statement').click(); await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await waitForUploadCompletion(page);
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('review-session-v1') || '{}').sourceMetadata?.isDuplicateImport ?? false)).toBe(false);
});
test('ordinary encrypted import does not gain duplicate permission after a password retry', async ({ page }) => {
  await page.goto('/'); await uploadFile(page, fixture, { statementType: 'bank' });
  await expect(page.locator('#pdf-password')).toBeVisible();
  await unlock(page, 'wrong'); await expect(page.getByRole('dialog', { name: 'Incorrect Password' })).toBeVisible();
  await unlock(page, 'a17-secret'); await waitForUploadCompletion(page);
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('review-session-v1') || '{}').sourceMetadata?.isDuplicateImport ?? false)).toBe(false);
});
test('a terminal extraction failure after Import Anyway leaves the next file independent', async ({ context, page }) => {
  test.setTimeout(90000);
  await seedDuplicate(context, plainPdf);
  const failed = await mockLLMResponse(page, 'wrong_schema', { statementType: 'bank', contextLength: 16384 });
  await page.goto('/');
  const savedBefore = await getTransactionsFromStorage(page);
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  await selectAgain(page, plainPdf);
  await page.getByRole('button', { name: 'Import Anyway', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: /error:/i })).toBeVisible({ timeout: 60000 });
  expect(failed.getCapturedPrompts().some(prompt => prompt.includes('extract ALL individual transactions'))).toBe(true);
  expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
  expect(await getTransactionsFromStorage(page)).toEqual(savedBefore);

  await selectAgain(page, replacementCsv);
  await continueAsBank(page);
  await waitForUploadCompletion(page);
  await expectReviewRows(page, replacementRows, 'bank');
  const session = await page.evaluate(() => JSON.parse(sessionStorage.getItem('review-session-v1') || '{}'));
  expect(session.sourceMetadata?.isDuplicateImport ?? false).toBe(false);
  expect(session.sourceMetadata?.sourceFileHash).not.toBe(savedBefore[0].sourceFileHash);
  expect(await getTransactionsFromStorage(page)).toEqual(savedBefore);
});
async function forceManualTypeSelection(page: Page) {
  let detectionCalls = 0;
  await page.route('**/v1/chat/completions', async route => {
    const body = route.request().postDataJSON();
    const prompt = body.messages.map((message: { content: string }) => message.content).join('\n');
    if (prompt.includes('Analyze this document and determine whether it is a BANK statement')) {
      detectionCalls++;
      await route.fulfill({ json: { choices: [{ message: { content: '{"type":"unknown","confidence":0.2}' }, finish_reason: 'stop' }] } });
    } else await route.fallback();
  });
  return () => detectionCalls;
}

test('manual type recovery keeps the real PDF password and does not gain duplicate permission', async ({ page }) => {
  const detectionCalls = await forceManualTypeSelection(page);
  await page.goto('/'); await uploadFile(page, fixture, { statementType: 'auto' });
  await expect(page.locator('#pdf-password')).toBeVisible(); await unlock(page, 'a17-secret');
  await expect(page.locator('#bank-statement')).toBeVisible();
  await page.locator('#bank-statement').click(); await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await waitForUploadCompletion(page);
  expect(detectionCalls()).toBe(1); await expect(page.locator('#pdf-password')).toHaveCount(0);
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('review-session-v1') || '{}').sourceMetadata?.isDuplicateImport ?? false)).toBe(false);
  await expectReviewRows(page, extracted.map(row => [row.description, row.amount, row.type]), 'bank');
});
for (const action of ['Cancel', 'Escape', 'Close'] as const) {
  test(`manual type recovery ${action} discards the unlocked PDF and its password`, async ({ page }) => {
    const detectionCalls = await forceManualTypeSelection(page);
    await page.goto('/');
    await uploadFile(page, fixture, { statementType: 'auto' });
    await unlock(page, 'a17-secret');
    await expect(page.locator('#bank-statement')).toBeVisible();
    const recovery = page.getByRole('dialog').filter({ has: page.locator('#bank-statement') });
    if (action === 'Escape') await page.keyboard.press('Escape');
    else await recovery.getByRole('button', { name: action, exact: true }).click();
    await expect(recovery).toHaveCount(0);
    expect(detectionCalls()).toBe(1);
    expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
    expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);

    await selectAgain(page, fixture);
    await continueAsBank(page);
    const password = page.getByRole('dialog', { name: 'Password Required', exact: true });
    await expect(password).toBeVisible();
    await expect(page.locator('#pdf-password')).toHaveValue('');
    expect(detectionCalls()).toBe(1);
  });

  test(`duplicate notice ${action} makes no extraction request or saved change`, async ({ context, page }) => {
    await seedDuplicate(context);
    const generationRequests: string[] = [];
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/v1/chat/completions')) generationRequests.push(request.url());
    });
    await page.goto('/');
    const savedBefore = await getTransactionsFromStorage(page);
    await page.getByRole('button', { name: 'Upload', exact: true }).click();
    await selectAgain(page, fixture);
    const notice = page.getByRole('dialog', { name: 'Duplicate Statement Detected', exact: true });
    await expect(notice).toBeVisible();
    if (action === 'Escape') await page.keyboard.press('Escape');
    else await notice.getByRole('button', { name: action, exact: true }).click();
    await expect(notice).toHaveCount(0);
    await expect(page.locator('#pdf-password')).toHaveCount(0);
    expect(generationRequests).toEqual([]);
    expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
    expect(await getTransactionsFromStorage(page)).toEqual(savedBefore);

    await selectAgain(page, replacementCsv);
    await continueAsBank(page);
    await waitForUploadCompletion(page);
    await expectReviewRows(page, replacementRows, 'bank');
    const session = await page.evaluate(() => JSON.parse(sessionStorage.getItem('review-session-v1') || '{}'));
    expect(session.sourceMetadata?.isDuplicateImport ?? false).toBe(false);
  });
}
test('file check failure logs the failed phase and leaves Review empty', async ({ page }) => {
  const events = captureUploadEvents(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Upload Statement', exact: true }).click();
  await page.evaluate(() => {
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    crypto.subtle.digest = async () => {
      crypto.subtle.digest = digest;
      throw new Error('Digest unavailable');
    };
  });
  await selectAgain(page, replacementCsv);
  await expect(page.getByRole('alert').filter({ hasText: 'Digest unavailable' })).toBeVisible();
  await expect(page).not.toHaveURL(/\/review/);
  expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
  expect(await events()).toEqual([
    ['warning', 'handleFileSelect', 'File check failed', { elapsedMilliseconds: expect.any(Number) }],
  ]);
});

for (const outcome of ['success', 'error'] as const) {
  test(`cancelled native file hash ${outcome} cannot replace the next import`, async ({ context, page }) => {
    const events = captureUploadEvents(page);
    await context.addInitScript(({ outcome }) => {
      const digest = crypto.subtle.digest.bind(crypto.subtle); let first = true;
      crypto.subtle.digest = async (...args: Parameters<SubtleCrypto['digest']>) => {
        const result = await digest(...args);
        if (first) {
          first = false; window.a17HashEntered = true;
          await new Promise<void>(resolve => { window.a17ReleaseHash = resolve; });
          if (outcome === 'error') throw new Error('OLD HASH FAILED');
        }
        return result;
      };
    }, { outcome });
    await page.goto('/'); await page.getByRole('button', { name: 'Upload Statement', exact: true }).click();
    await selectAgain(page, path.resolve('tests/fixtures/merchant-rule-training.csv'));
    await expect.poll(() => page.evaluate(() => window.a17HashEntered)).toBe(true);
    await page.getByRole('button', { name: 'Close upload dialog', exact: true }).click();
    await page.getByRole('button', { name: 'Yes, Cancel', exact: true }).click();
    await uploadFile(page, path.resolve('tests/fixtures/bank_clean.csv'), { statementType: 'bank' });
    await waitForUploadCompletion(page);
    const current = await getReviewSessionTransactions(page); expect(current).toHaveLength(10);
    await page.evaluate(() => { if (!window.a17ReleaseHash) throw new Error('Hash was not held'); window.a17ReleaseHash(); });
    await expect(page.getByText('OLD HASH FAILED', { exact: false })).toHaveCount(0);
    expect(await getReviewSessionTransactions(page)).toEqual(current);
    expect(await events()).toEqual([
      ['log', 'cancelProcessing', 'File processing cancelled', { phase: 'file-check', elapsedMilliseconds: expect.any(Number) }],
      checked,
      ['log', 'processReviewSession', 'Extraction finished; opening Review',
        { transactionCount: 10, extractionFailureCount: 0, elapsedMilliseconds: expect.any(Number) }],
    ]);
  });
}
for (const extension of ['xls', 'xlsx']) {
  test(`two financial worksheets in ${extension} cannot silently lose a posting`, async ({ page }) => {
    const workbook = XLSX.utils.book_new();
    for (const name of ['May', 'June']) {
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
        ['Date', 'Description', 'Debit', 'Credit'],
        [name === 'May' ? '2025-05-05' : '2025-06-05', name + ' purchase', 35, ''],
      ]), name);
    }
    await page.goto('/');
    await page.getByRole('button', { name: 'Upload', exact: true }).click();
    await page.locator('#file-upload').setInputFiles({
      name: 'monthly.' + extension,
      mimeType: extension === 'xls' ? 'application/vnd.ms-excel' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: XLSX.write(workbook, { bookType: extension === 'xls' ? 'xls' : 'xlsx', type: 'buffer' }),
    });
    await continueAsBank(page);
    await expect(page.getByRole('alert').filter({ hasText: /multiple worksheets/i })).toBeVisible();
    expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
    expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
  });

  test(`genuine ${extension} imports both exact financial rows and rejects a multiple-sheet workbook`, async ({ page }) => {
    const events = captureUploadEvents(page);
    await page.goto('/'); await uploadFile(page, path.resolve('tests/fixtures/multiple-transaction-sheets.' + extension), { statementType: 'bank' });
    await expect(page.getByRole('alert').filter({ hasText: /multiple worksheets/i })).toBeVisible();
    await expect(page).not.toHaveURL(/\/review/);
    expect(await events()).toEqual([
      checked, ['warning', 'processPendingRequest', 'File extraction failed', { elapsedMilliseconds: expect.any(Number) }],
    ]);
    expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
    expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
    await selectAgain(page, path.resolve('tests/fixtures/import-bank-statement.' + extension));
    await page.locator('#bank-statement').click(); await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await waitForUploadCompletion(page);
    await expectReviewRows(page, [['RIVER CAFE', 10, 'debit'], ['SALARY CREDIT', 200, 'credit']], 'bank');
    expect((await events()).slice(2)).toEqual([
      checked, ['log', 'processReviewSession', 'Extraction finished; opening Review',
        { transactionCount: 2, extractionFailureCount: 0, elapsedMilliseconds: expect.any(Number) }],
    ]);
  });
}
for (const count of [0, 1]) {
  test(`real incomplete CSV with ${count} recovered rows opens a blocked review without a success announcement`, async ({ page }) => {
    const events = captureUploadEvents(page);
    await page.goto('/');
    const successes: string[] = [];
    await page.exposeFunction('recordSuccess', (message: string) => successes.push(message));
    await page.evaluate(() => {
      new MutationObserver(records => {
        for (const record of records) for (const node of Array.from(record.addedNodes)) {
          if (node.textContent?.includes('Statement processed successfully')) {
            window.recordSuccess(node.textContent);
          }
        }
      }).observe(document.body, { subtree: true, childList: true });
    });
    await uploadFile(page, path.resolve('tests/fixtures/' + (count === 0
      ? 'statement-with-no-recoverable-rows.csv' : 'statement-with-one-recovered-row.csv')), { statementType: 'bank' });
    await waitForUploadCompletion(page);
    await expect(page.getByText('Extraction incomplete', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Confirm & Import', exact: true })).toBeDisabled();
    expect(await getReviewSessionTransactions(page)).toHaveLength(count);
    expect(await events()).toEqual([
      checked, ['log', 'processReviewSession', 'Partial extraction; opening Review',
        { transactionCount: count, extractionFailureCount: 1, elapsedMilliseconds: expect.any(Number) }],
    ]);
    expect(successes).toEqual([]);
    await expect(page.getByText(/Statement processed successfully|Successfully parsed|Parsed \d+ transactions/)).toHaveCount(0);
    expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
  });
}
test('a model credit against an explicit PDF DR marker is rejected by source verification', async ({ page }) => {
  await mockLLMResponse(page, 'valid_transactions', { statementType: 'bank', contextLength: 16384, transactions: [
    { date: '2025-10-03', description: 'RIVER CAFE', amount: 10, type: 'credit' },
  ] });
  await page.goto('/'); await uploadFile(page, path.resolve('tests/fixtures/debit-marker-statement.pdf'), { statementType: 'bank' });
  await waitForUploadCompletion(page);
  const session = await page.evaluate(() => JSON.parse(sessionStorage.getItem('review-session-v1') || '{}'));
  expect(session.verificationReport.rejected).toHaveLength(1);
  expect(session.verificationReport.verified).toHaveLength(0);
  // Transaction.toJSON deliberately omits transient source-check details.
  // The real engine's contradiction flags are pinned separately in its unit tests;
  // here assert the actual persisted ID, score and user-visible warning contract.
  expect(session.verificationReport.rejected[0].id).toBe(session.transactions[0].id);
  expect(session.transactions[0].verificationConfidence).toBeGreaterThanOrEqual(0);
  expect(session.transactions[0].verificationConfidence).toBeLessThan(0.75);
  expect(session.transactions[0].reviewReasons).toContain('low_confidence');
  await expect(page.getByRole('row').filter({ hasText: 'RIVER CAFE' })).toBeVisible();
  await page.reload();
  const restored = await getReviewSessionTransactions(page);
  expect(restored[0].reviewReasons).toContain('low_confidence');
  expect(restored[0].verificationConfidence).toBe(session.transactions[0].verificationConfidence);
});
for (const lateResult of ['success', 'error']) {
  test(`cancelled PDF ignores late network ${lateResult} while a replacement import runs`, async ({ page }) => {
    await page.unroute('**/v1/chat/completions');
    let release: () => void = () => { throw new Error('Not held'); };
    const held = new Promise<void>(resolve => { release = resolve; });
    let settled = false;
    let entered = false;
    await page.route('**/v1/chat/completions', async route => {
      const body = route.request().postDataJSON();
      const prompt = body.messages.map((message: { content: string }) => message.content).join('\n');
      if (prompt.includes('Your task is to extract ALL individual transactions')) {
        entered = true; await held;
        try {
          if (lateResult === 'error') await route.fulfill({ status: 400, body: 'STALE ERROR' });
          else await route.fulfill({ json: { choices: [{ message: { content: JSON.stringify({ transactions: extracted }) }, finish_reason: 'stop' }] } });
        } catch (error) {
          if (!route.request().failure()) throw error;
        } finally { settled = true; }
      } else await route.fulfill({ json: { choices: [{ message: { content: prompt.includes('ACCOUNT SUMMARY') ? '{"statementDate":"2025-10-31","openingBalance":1000,"closingBalance":1170}' : '{"transactions":[]}' }, finish_reason: 'stop' }] } });
    });
    await page.goto('/'); await uploadFile(page, path.resolve('tests/fixtures/import-bank-statement.pdf'), { statementType: 'bank' });
    await expect.poll(() => entered).toBe(true);
    await page.getByRole('button', { name: 'Close upload dialog', exact: true }).click();
    await page.getByRole('button', { name: 'Yes, Cancel', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Close upload dialog', exact: true })).toHaveCount(0);
    await page.unroute('**/v1/chat/completions');
    await mockCategorizationAPI(page.context());
    await uploadFile(page, path.resolve('tests/fixtures/merchant-rule-training.csv'), { statementType: 'bank' });
    await waitForUploadCompletion(page);
    const replacement = await getReviewSessionTransactions(page);
    expect(replacement.map(row => row.description)).toEqual(['EXAMPLE SHOP']);
    release();
    await expect.poll(() => settled).toBe(true);
    await expect(page.getByRole('row').filter({ hasText: 'EXAMPLE SHOP' })).toBeVisible();
    expect(await getReviewSessionTransactions(page)).toEqual(replacement);
    await expect(page.getByText(/STALE ERROR/)).toHaveCount(0);
    await page.reload();
    expect(await getReviewSessionTransactions(page)).toEqual(replacement);
    expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
    await expect(page.getByText('STALE ERROR', { exact: false })).toHaveCount(0);
  });
}
