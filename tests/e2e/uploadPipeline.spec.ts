import { test, expect } from '@playwright/test';
import { uploadFile, waitForUploadCompletion, setupTestContext, mockCategorizationAPI } from './helpers/e2eHelpers';
import { getTransactionsFromStorage, clearAllStorage } from '../utils/storageHelpers';
import { expectReviewRows, BANK_CLEAN_ROWS, BANK_NOISY_ROWS } from './helpers/importContracts';
import path from 'node:path';
test.beforeEach(async ({ page, context }) => {
  await clearAllStorage(context); await setupTestContext(context); await mockCategorizationAPI(context); await page.goto('/');
});
test('clean CSV extracts exactly the ten transactions, excluding balance rows', async ({ page }) => {
  await uploadFile(page, path.resolve('tests/fixtures/bank_clean.csv'), { statementType: 'bank' });
  await waitForUploadCompletion(page);
  await expectReviewRows(page, BANK_CLEAN_ROWS, 'bank');
  expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
});
for (const fixture of ['bank_noisy.csv']) {
  test(`${fixture} reports incomplete extraction and cannot commit recovered rows`, async ({ page }) => {
    await uploadFile(page, path.resolve('tests/fixtures', fixture), { statementType: 'bank' });
    await waitForUploadCompletion(page);
    await expect(page.getByText('Extraction incomplete', { exact: true })).toBeVisible();
    await expectReviewRows(page, BANK_NOISY_ROWS, 'bank');
    await expect(page.getByText('AMAZON IN PURCHASE', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Confirm & Import', exact: true })).toBeDisabled();
    expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
    await expect(page.getByRole('row').filter({ hasText: 'MALFORMED ENTRY' })).toHaveCount(0);
    await page.reload();
    await expectReviewRows(page, BANK_NOISY_ROWS, 'bank');
    await expect(page.getByText('Extraction incomplete', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Confirm & Import', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page).toHaveURL(/\/$/);
    await uploadFile(page, path.resolve('tests/fixtures/bank_clean.csv'), { statementType: 'bank' });
    await waitForUploadCompletion(page);
    await expectReviewRows(page, BANK_CLEAN_ROWS, 'bank');
    await expect(page.getByText('Extraction incomplete', { exact: true })).toHaveCount(0);
  });
}

test('an unsupported amount header fails without staging rows and permits a clean CSV retry', async ({ page }) => {
  await uploadFile(page, path.resolve('tests/fixtures/bank_broken.csv'), { statementType: 'bank' });
  await expect(page.getByRole('alert').filter({ hasText: /Could not find amount\/debit\/credit columns.*Amt/i })).toBeVisible();
  await expect(page).not.toHaveURL(/\/review$/);
  expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
  expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
  await page.getByRole('button', { name: 'Close upload dialog', exact: true }).click();
  await uploadFile(page, path.resolve('tests/fixtures/bank_clean.csv'), { statementType: 'bank' });
  await waitForUploadCompletion(page);
  await expectReviewRows(page, BANK_CLEAN_ROWS, 'bank');
});
