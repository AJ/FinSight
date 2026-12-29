import { test, expect, type Page } from '@playwright/test';
import { bankRow, seedReview } from './helpers/uiFixtures';
import path from 'node:path';
import { mockCategorizationAPI, setupTestContext, uploadFile, waitForUploadCompletion } from './helpers/e2eHelpers';
import { getReviewSessionTransactions } from '../utils/storageHelpers';

const firstStatement = path.resolve('tests/fixtures/duplicate-bank-import.csv');
const nextStatement = path.resolve('tests/fixtures/bank_clean.csv');

test.beforeEach(async ({ context }) => {
  await setupTestContext(context);
  await mockCategorizationAPI(context);
});

async function selectEmptyStatement(page: Page) {
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  await page.locator('#file-upload').setInputFiles({
    name: 'empty-statement.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('Date,Description,Amount,Type\n2025-10-04,ZERO POSTING,0.00,Debit\n'),
  });
  await page.locator('#bank-statement').click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
}

test('declining replacement preserves the current review; confirming clears it even when the new import is empty', async ({ page }) => {
  await page.goto('/');
  await uploadFile(page, firstStatement, { statementType: 'bank' });
  await waitForUploadCompletion(page);
  const originalRows = await getReviewSessionTransactions(page);
  expect(originalRows).toHaveLength(2);

  await selectEmptyStatement(page);
  const warning = page.getByRole('dialog', { name: 'Replace unfinished review?' });
  await expect(warning).toContainText('You have an unfinished review. Importing this statement will replace it and discard your unsaved changes.');
  await expect(warning).not.toContainText('duplicate-bank-import.csv');
  await expect(warning).not.toContainText('empty-statement.csv');
  expect(await getReviewSessionTransactions(page)).toEqual(originalRows);

  await warning.getByRole('button', { name: 'Continue reviewing' }).click();
  await expect(warning).toHaveCount(0);
  await expect(page).toHaveURL(/\/review$/);
  expect(await getReviewSessionTransactions(page)).toEqual(originalRows);
  await expect(page.getByRole('dialog', { name: 'Upload Statement' })).toHaveCount(0);
  await expect(page.getByRole('row').filter({ hasText: 'GROCERY PURCHASE' })).toBeVisible();

  await selectEmptyStatement(page);
  await warning.getByRole('button', { name: 'Import anyway' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByText(/No transactions found/)).toContainText('correct statement type');
  await expect(page.getByText(/enabling AI parsing/)).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
  await expect(page.getByText('GROCERY PURCHASE')).toHaveCount(0);
});

test('confirming replacement removes the old review before staging a new one', async ({ page }) => {
  await page.goto('/');
  await uploadFile(page, firstStatement, { statementType: 'bank' });
  await waitForUploadCompletion(page);
  const oldRows = await getReviewSessionTransactions(page);

  await uploadFile(page, nextStatement, { statementType: 'bank' });
  const warning = page.getByRole('dialog', { name: 'Replace unfinished review?' });
  expect(await getReviewSessionTransactions(page)).toEqual(oldRows);
  await warning.getByRole('button', { name: 'Import anyway' }).click();
  await expect.poll(() => page.evaluate(() => {
    const stored = sessionStorage.getItem('review-session-v1');
    return stored ? JSON.parse(stored).fileName : null;
  })).toBe('bank_clean.csv');
  await expect(page).toHaveURL(/\/review$/);
  const newRows = await getReviewSessionTransactions(page);
  expect(newRows).not.toEqual(oldRows);
  expect(newRows.some(row => row.description === 'GROCERY PURCHASE')).toBe(false);
  expect(newRows.some(row => typeof row.description === 'string' && row.description.includes('SALARY CREDIT-ACME CORP'))).toBe(true);
});

for (const from of ['/', '/transactions', '/budget?tab=plan&month=2026-04']) {
  test('Continue reviewing returns to the edited draft from ' + from, async ({ page }) => {
    await page.goto('/');
    await uploadFile(page, firstStatement, { statementType: 'bank' });
    await waitForUploadCompletion(page);
    const row = page.locator('tbody tr').filter({ hasText: 'GROCERY PURCHASE' });
    await row.getByRole('cell').last().getByRole('button').nth(-2).click();
    const dialog = page.getByRole('dialog', { name: 'Edit Transaction' });
    await dialog.locator('#edit-desc').fill('CORRECTED ORDER');
    await dialog.locator('#edit-amount').fill('22.75');
    await dialog.locator('#edit-subtype').selectOption('purchase');
    await dialog.locator('#edit-category').selectOption('shopping');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(() => getReviewSessionTransactions(page)).toContainEqual(expect.objectContaining({
      description: 'CORRECTED ORDER', amount: 22.75, category: 'shopping',
    }));
    await page.goto(from);
    if (from.startsWith('/budget')) await page.getByLabel('Total Budget').fill('321');
    await selectEmptyStatement(page);
    await page.getByRole('button', { name: 'Continue reviewing' }).click();
    await expect(page.getByRole('dialog', { name: 'Upload Statement' })).toHaveCount(0);
    if (from.startsWith('/budget')) {
      const prompt = page.getByRole('dialog', { name: 'Unsaved changes' });
      await prompt.getByRole('button', { name: 'Cancel' }).click();
      await expect(page.getByLabel('Total Budget')).toHaveValue('321');
      await page.getByRole('button', { name: 'Open Review' }).click();
      await prompt.getByRole('button', { name: 'Discard' }).click();
    }
    await expect(page).toHaveURL(/\/review$/);
    await expect(page.locator('tbody tr').filter({ hasText: 'CORRECTED ORDER' })).toBeVisible();
    await page.reload();
    await expect(page.locator('tbody tr').filter({ hasText: 'CORRECTED ORDER' })).toBeVisible();
    expect(await getReviewSessionTransactions(page)).toContainEqual(expect.objectContaining({
      description: 'CORRECTED ORDER', amount: 22.75, category: 'shopping',
    }));
  });
}

for (const outcome of ['discard blocked', 'read failure', 'password cancelled']) {
  test('replacing an unfinished review when ' + outcome, async ({ page }) => {
    await page.goto('/');
    await uploadFile(page, firstStatement, { statementType: 'bank' });
    await waitForUploadCompletion(page);
    const original = await getReviewSessionTransactions(page);
    if (outcome === 'discard blocked') {
      await page.evaluate(() => {
        const remove = Storage.prototype.removeItem;
        Storage.prototype.removeItem = function(key) {
          if (key === 'review-session-v1') throw new DOMException('Blocked', 'SecurityError');
          remove.call(this, key);
        };
      });
    }
    const file = outcome === 'password cancelled' ? 'password-protected-bank-statement.pdf' : 'bank_broken.csv';
    await uploadFile(page, path.resolve('tests/fixtures', file), { statementType: 'bank' });
    await page.getByRole('button', { name: 'Import anyway' }).click();
    if (outcome === 'discard blocked') {
      await expect(page.getByRole('alert').filter({ hasText: 'Could not discard' })).toBeVisible();
      expect(await getReviewSessionTransactions(page)).toEqual(original);
      await expect(page).toHaveURL(/\/review$/);
      return;
    }
    if (outcome === 'password cancelled') {
      await expect(page.locator('#pdf-password')).toBeVisible();
      expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    } else {
      await expect(page.getByRole('alert').filter({ hasText: /amount/i })).toBeVisible();
    }
    await expect(page).toHaveURL(/\/$/);
    expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
  });
}

test('Continue reviewing retains a dismissed flag after reopening Review', async ({ context, page }) => {
  await seedReview(context, [bankRow({ categoryConfidence: 0.6, reviewReasons: ['low_confidence'] })]);
  await page.goto('/review');
  await page.getByRole('button', { name: 'Review flags for Market purchase' }).click();
  await page.getByRole('dialog', { name: 'Review details' }).getByRole('button', { name: 'Dismiss', exact: true }).click();
  const row = async () => (await getReviewSessionTransactions(page))[0];
  await expect.poll(row).toMatchObject({ reviewReasons: [], dismissedReviewReasons: ['low_confidence'] });
  await page.goto('/transactions');
  await selectEmptyStatement(page);
  await page.getByRole('button', { name: 'Continue reviewing' }).click();
  await expect(page).toHaveURL(/\/review$/);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Review flags for Market purchase' })).toBeVisible();
  expect(await row()).toMatchObject({ reviewReasons: [], dismissedReviewReasons: ['low_confidence'] });
});
