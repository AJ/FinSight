import { test, expect } from '@playwright/test';
import { setupTestContext } from '../e2e/helpers/e2eHelpers';
import { bankRow, seedLedger, seedReview } from '../e2e/helpers/uiFixtures';
import { getReviewSessionTransactions, getTransactionsFromStorage } from '../utils/storageHelpers';

test.describe('Review current UI', () => {
  test.beforeEach(async ({ context }) => { await setupTestContext(context); });

  test('missing review redirects instead of displaying an editable empty import', async ({ page }) => {
    await page.goto('/review');
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('heading', { name: 'Welcome to FinSight' })).toBeVisible();
  });

  test('classified rows are editable and edits survive reload before confirmation', async ({ context, page }) => {
    await seedReview(context, [bankRow({ id: 'review-1', description: 'AMAZON Purchase', category: 'shopping' })]);
    await page.goto('/review');
    const row = page.getByRole('row').filter({ hasText: 'AMAZON Purchase' });
    await expect(row).toContainText('Shopping');
    await row.getByRole('button').first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: 'Edit Transaction' })).toBeVisible();
    await dialog.locator('#edit-category').selectOption('dining');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(row).toContainText('Dining');
    await expect.poll(async () => (await getReviewSessionTransactions(page)).map(t => t.category)).toEqual(['dining']);
    await page.reload();
    await expect(row).toContainText('Dining');
    await expect(row).not.toContainText('Shopping');
  });

  test('cancel clears the review without saving transactions', async ({ context, page }) => {
    await seedLedger(context, [bankRow({ id: 'existing-purchase', description: 'Previously saved purchase' })]);
    await seedReview(context, [bankRow()]);
    await page.goto('/review');
    const originalLedger = await getTransactionsFromStorage(page);
    expect(originalLedger.map(row => row.id)).toEqual(['existing-purchase']);
    await expect(page.getByRole('button', { name: 'Confirm & Import', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page).toHaveURL(/\/$/);
    expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
    await page.reload();
    expect(await getTransactionsFromStorage(page)).toEqual(originalLedger);
    expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
  });

  test('incomplete extraction blocks confirmation while recovered rows remain inspectable', async ({ context, page }) => {
    await seedReview(context, [bankRow()], false, { sourceMetadata: { extractionFailures: [
      { location: 'CSV data record 2', reason: 'Invalid Amount "ABC".' },
    ] } });
    await page.goto('/review');
    await expect(page.getByText('Extraction incomplete', { exact: true })).toBeVisible();
    const recovered = page.getByRole('row').filter({ hasText: 'Market purchase' });
    const confirm = page.getByRole('button', { name: 'Confirm & Import', exact: true });
    await expect(recovered).toBeVisible();
    await expect(confirm).toBeDisabled();

    await recovered.getByRole('button').last().click();
    await expect(recovered).toHaveCount(0);
    await expect.poll(() => getReviewSessionTransactions(page)).toEqual([]);
    await page.reload();
    await expect(page).toHaveURL(/\/review$/);
    await expect(page.getByText('Extraction incomplete', { exact: true })).toBeVisible();
    await page.getByText('Show extraction issues (1)', { exact: true }).click();
    await expect(page.getByText('CSV data record 2: Invalid Amount "ABC".', { exact: true })).toBeVisible();
    await expect(confirm).toBeDisabled();
    await expect(recovered).toHaveCount(0);
    expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
  });

  test('Review keeps the staged import while the parked CSV export is hidden', async ({ context, page }) => {
    await seedLedger(context, [bankRow({ id: 'prior-row', description: 'Previously saved purchase' })]);
    await seedReview(context, [
      bankRow({ description: 'Market, "weekly" purchase', amount: 2000.25 }),
      bankRow({ id: 'fuel', date: '2025-11-11T12:00:00.000Z', description: 'Fuel purchase', amount: 550, merchant: undefined }),
    ]);
    await page.goto('/review');
    const staged = await getReviewSessionTransactions(page);
    const originalLedger = await getTransactionsFromStorage(page);
    expect(originalLedger.map(row => row.id)).toEqual(['prior-row']);
    await expect(page.getByRole('button', { name: 'Export CSV', exact: true })).toHaveCount(0);
    await expect(page.getByText('Market, "weekly" purchase')).toBeVisible();
    expect(await getReviewSessionTransactions(page)).toEqual(staged);
    expect(await getTransactionsFromStorage(page)).toEqual(originalLedger);
  });
});
