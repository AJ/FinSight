import { test, expect } from '@playwright/test';
import { setupTestContext } from './helpers/e2eHelpers';
import { bankRow, seedReview } from './helpers/uiFixtures';

test('Review keeps import actions without offering the parked CSV export', async ({ context, page }) => {
  await setupTestContext(context);
  await seedReview(context, [bankRow()]);

  await page.goto('/review');

  await expect(page.getByRole('heading', { name: 'Review Transactions' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Export CSV' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Confirm & Import' })).toBeVisible();
});
