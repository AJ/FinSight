import { test, expect } from '@playwright/test';
import { setupTestContext } from '../e2e/helpers/e2eHelpers';
import { expectImportDashboard } from '../e2e/helpers/importContracts';
import { bankRow, seedReview } from '../e2e/helpers/uiFixtures';
import { getReviewSessionTransactions, getTransactionsFromStorage } from '../utils/storageHelpers';
test.beforeEach(async ({ context }) => { await setupTestContext(context); });
test('partial chunk results preserve every recovered row and block confirmation across reload', async ({ context, page }) => {
  const rows = [bankRow({ id: 'first', description: 'Grocery Store', amount: 2500 }),
    bankRow({ id: 'last', description: 'Electricity Bill', amount: 1800, category: 'utilities' })];
  const failedChunks = ['Chunk 2/4 (lines 181-360)', 'Chunk 3/4 (lines 349-528)'];
  const extractionFailures = [{ location: failedChunks[0], reason: 'A source row has conflicting billed amounts after three attempts.' }];
  await seedReview(context, rows, false, { format: 'pdf', fileName: 'statement.pdf', sourceMetadata: { failedChunks, extractionFailures } });
  await page.goto('/review');
  const assertRecovered = async () => {
    expect(await getReviewSessionTransactions(page)).toEqual(rows);
    await expect(page.locator('tbody tr')).toHaveCount(2);
    await expect(page.locator('tbody tr').filter({ hasText: 'Grocery Store' })).toContainText('2,500');
    await expect(page.locator('tbody tr').filter({ hasText: 'Electricity Bill' })).toContainText('1,800');
  };
  await assertRecovered();
  await expect(page.getByText('Extraction incomplete', { exact: true })).toBeVisible();
  await expect(page.getByText('Cancel this review, then select the statement file again to restart extraction.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Confirm & Import', exact: true })).toBeDisabled();
  await page.getByText('Show extraction issues (2)', { exact: true }).click();
  await expect(page.getByText(extractionFailures[0].reason, { exact: false })).toBeVisible();
  // Typed detail replaces, rather than repeats, the legacy section warning.
  await expect(page.getByText(failedChunks[0], { exact: false })).toHaveCount(1);
  await page.reload();
  await assertRecovered();
  const metadata = await page.evaluate(() => JSON.parse(sessionStorage.getItem('review-session-v1') || '{}').sourceMetadata);
  expect(metadata).toEqual({ failedChunks, extractionFailures });
  await expect(page.getByRole('button', { name: 'Confirm & Import', exact: true })).toBeDisabled();
  expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
});
test('complete chunk metadata neither fabricates an extraction warning nor reseeds a consumed review', async ({ context, page }) => {
  const rows = [bankRow({ id: 'one', amount: 100, description: 'Txn From Chunk 1' }),
    bankRow({ id: 'two', amount: 200, description: 'Txn From Chunk 2', category: 'dining' })];
  await seedReview(context, rows, false, { format: 'pdf', fileName: 'statement.pdf', sourceMetadata: { failedChunks: [] } });
  await page.goto('/review');
  await expect(page.locator('tbody tr')).toHaveCount(2);
  await expect(page.getByText('Extraction incomplete', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Confirm & Import', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Confirm & Import', exact: true }).click();
  await expectImportDashboard(page);
  expect(await getTransactionsFromStorage(page)).toHaveLength(2);
  await page.reload();
  expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
  expect((await getTransactionsFromStorage(page)).map(row => row.id).sort()).toEqual(['one','two']);
});
