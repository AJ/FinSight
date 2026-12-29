import { test, expect, type Page } from '@playwright/test';
import {
  uploadFile,
  waitForUploadCompletion,
  setupTestContext,
} from '@tests/e2e/helpers/e2eHelpers';
import {
  getReviewSessionTransactions,
  validateTransactionShape,
  clearAllStorage,
} from '@tests/utils/storageHelpers';
import { mockLLMResponse } from '@tests/mocks/llmMocker';
import { BANK_PDF_POSTINGS, expectReviewRows } from './helpers/importContracts';
import * as path from 'path';

const FIXTURES_DIR = path.resolve(__dirname, '../fixtures');

const ENCRYPTED_PDF = path.join(FIXTURES_DIR, 'password-protected-bank-statement.pdf');
const PASSWORD = 'a17-secret';

async function checkBankStatement(page: Page) {
  const rows = await getReviewSessionTransactions(page);
  await expectReviewRows(page, [
    ['RIVER CAFE MORNING ORDER', 10, 'debit'],
    ['SALARY CREDIT ACME', 200, 'credit'],
    ['MARKET PURCHASE WRAPPED-REF-0525', 20, 'debit'],
  ], 'bank');
  const dates = await page.evaluate(() => [3, 4, 5].map(day => new Date(2025, 9, day).toISOString()));
  expect(rows).toMatchObject(dates.map((date, i) => ({ date, amount: [10, 200, 20][i], localCurrency: { code: 'INR' } })));
  rows.forEach((row, index) => expect(validateTransactionShape(row, index)).toEqual([]));
}

test.describe('Password-Protected PDF Upload', () => {
  test.beforeEach(async ({ page, context }) => {
    await clearAllStorage(context);
    await setupTestContext(context);
    await mockLLMResponse(page, 'valid_transactions', { statementType: 'bank', transactions: BANK_PDF_POSTINGS, contextLength: 16384 });
    await page.goto('/');
  });

  test('correct password extracts successfully', async ({ page }) => {
    // Upload encrypted PDF — app should detect encryption and show password dialog
    await uploadFile(page, ENCRYPTED_PDF, { statementType: 'bank' });

    // Password dialog should appear
    const passwordInput = page.locator('#pdf-password');
    await expect(passwordInput).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('Password Required')).toBeVisible();

    // Enter correct password and submit
    await passwordInput.fill(PASSWORD);
    await page
      .getByRole('button', { name: 'Unlock & Parse', exact: true })
      .click();

    // Should redirect to /review with extracted transactions
    await waitForUploadCompletion(page);
    await expect(page).toHaveURL(/\/review/);

    await checkBankStatement(page);
  });

  test('wrong password shows error, retry with correct password succeeds', async ({
    page,
  }) => {
    // Upload encrypted PDF — app should detect encryption and show password dialog
    await uploadFile(page, ENCRYPTED_PDF, { statementType: 'bank' });

    const passwordInput = page.locator('#pdf-password');
    await expect(passwordInput).toBeVisible({ timeout: 30_000 });

    // Enter wrong password
    await passwordInput.fill('wrongpass');
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Show password' })).toBeFocused();
    await page.keyboard.press('Space');
    await expect(passwordInput).toHaveAttribute('type', 'text');
    await page.keyboard.press('Enter');
    await expect(passwordInput).toHaveAttribute('type', 'password');
    await page.keyboard.press('Space');
    await page.keyboard.press('Shift+Tab');
    await expect(passwordInput).toBeFocused();
    await expect(passwordInput).toHaveValue('wrongpass');
    await page
      .getByRole('button', { name: 'Unlock & Parse', exact: true })
      .click();

    // Should show incorrect-password error message
    await expect(page.getByText(/Incorrect password.*attempt/i)).toBeVisible({
      timeout: 10_000,
    });

    await expect(passwordInput).toHaveValue('');
    await expect(passwordInput).toHaveAttribute('type', 'password');
    const retryInput = page.locator('#pdf-password');
    await expect(retryInput).toBeVisible({ timeout: 5_000 });

    // Enter correct password
    await retryInput.fill(PASSWORD);
    await page
      .getByRole('button', { name: 'Unlock & Parse', exact: true })
      .click();

    // Should redirect to /review with extracted transactions
    await waitForUploadCompletion(page);
    await expect(page).toHaveURL(/\/review/);

    await checkBankStatement(page);
  });

  for (const mode of ['plain', 'protected', 'retry'] as const) {
    test(`provider password rejection after ${mode} PDF never requests another file password`, async ({ page }) => {
      let dispatched = 0;
      await page.route('**/v1/chat/completions', async route => {
        dispatched++;
        await route.fulfill({ status: 401, json: { error: { message: 'Incorrect password for provider' } } });
      });
      await uploadFile(page, mode === 'plain' ? path.join(FIXTURES_DIR, 'import-bank-statement.pdf') : ENCRYPTED_PDF,
        { statementType: 'bank' });
      const input = page.locator('#pdf-password');
      if (mode === 'retry') {
        await input.fill('wrong');
        await input.press('Enter');
        await expect(page.getByText(/2 attempts remaining/)).toBeVisible();
        expect(dispatched).toBe(0);
      }
      if (mode !== 'plain') {
        await input.fill(PASSWORD);
        await input.press('Enter');
      }
      await expect(page.getByRole('alert').filter({ hasText: 'Incorrect password for provider' })).toBeVisible();
      expect(dispatched).toBeGreaterThan(0);
      await expect(input).toHaveCount(0);
      await expect(page.getByText(/configure Ollama/)).toHaveCount(0);
      expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
    });
  }

  test('a CSV header containing Password does not hide the missing date column error', async ({ page }) => {
    await page.getByRole('button', { name: 'Upload', exact: true }).click();
    await page.locator('#file-upload').setInputFiles({
      name: 'wrong-file.csv', mimeType: 'text/csv', buffer: Buffer.from('Name,Password\nExample,placeholder\n'),
    });
    await page.locator('#bank-statement').click();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: /Could not find a date column.*Password/ })).toBeVisible();
    await expect(page.locator('#pdf-password')).toHaveCount(0);
    await expect(page.getByText(/Settings → AI Connection/)).toHaveCount(0);
  });

  test('cancelling while opening a protected PDF stops the worker before a model request', async ({ page }) => {
    await uploadFile(page, ENCRYPTED_PDF, { statementType: 'bank' });
    const input = page.locator('#pdf-password');
    await input.fill(PASSWORD);
    let requests = 0;
    page.on('request', request => {
      if (request.url().endsWith('/v1/chat/completions')) requests++;
    });
    // Hold the real worker at its document boundary until the user cancels.
    await page.evaluate(() => {
      Worker.prototype.postMessage = new Proxy(Worker.prototype.postMessage, {
        apply(post, worker, args: unknown[]) {
          const message = args[0];
          if (message && typeof message === 'object' && 'action' in message && message.action === 'GetDocRequest') {
            Worker.prototype.postMessage = post;
            document.body.dataset.workerWaiting = 'true';
            return;
          }
          return Reflect.apply(post, worker, args);
        },
      });
    });
    await input.press('Enter');
    await expect(page.locator('body')).toHaveAttribute('data-worker-waiting', 'true');
    await expect(input).toHaveCount(0);
    await expect(page.getByText('Extracting text from document...')).toBeVisible();
    expect(page.workers()).toHaveLength(1);
    await page.getByLabel('Close upload dialog').click();
    await page.getByText('Yes, Cancel', { exact: true }).click();
    await expect.poll(() => page.workers().length).toBe(0);
    expect(requests).toBe(0);
    expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
    await uploadFile(page, ENCRYPTED_PDF, { statementType: 'bank' });
    await expect(input).toHaveValue('');
    await input.fill(PASSWORD);
    await input.press('Enter');
    await waitForUploadCompletion(page);
    await checkBankStatement(page);
  });
});
