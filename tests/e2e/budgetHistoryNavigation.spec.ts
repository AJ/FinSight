import { expect, test } from '@playwright/test';
import { setupTestContext } from './helpers/e2eHelpers';

test.beforeEach(async ({ page, context }) => {
  await setupTestContext(context);
  await page.goto('/budget?tab=track&month=2026-10');
});

test('Back and Forward keep the month, tab, and URL together', async ({ page }) => {
  await page.getByRole('button', { name: 'Previous month' }).click();
  await expect(page).toHaveURL(/tab=track&month=2026-09/);
  await expect(page.getByText('September 2026', { exact: true })).toBeVisible();

  await page.goBack();
  await expect(page).toHaveURL(/tab=track&month=2026-10/);
  await expect(page.getByText('October 2026', { exact: true })).toBeVisible();
  await expect(page.getByText('No transactions or budget for October 2026.')).toBeVisible();

  await page.goForward();
  await expect(page).toHaveURL(/tab=track&month=2026-09/);
  await expect(page.getByText('September 2026', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  await expect(page).toHaveURL(/tab=plan&month=2026-09/);
  await expect(page.getByLabel('Total Budget')).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/tab=track&month=2026-09/);
  await expect(page.getByLabel('Total Budget')).toHaveCount(0);
  await page.goForward();
  await expect(page).toHaveURL(/tab=plan&month=2026-09/);
  await expect(page.getByLabel('Total Budget')).toBeVisible();
});

test('Cancel preserves a dirty Plan draft and restores its URL; Discard follows history', async ({ page }) => {
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  await expect(page).toHaveURL(/tab=plan&month=2026-10/);
  await page.getByRole('button', { name: 'Next month' }).click();
  await expect(page).toHaveURL(/tab=plan&month=2026-11/);
  const total = page.getByLabel('Total Budget');
  await total.fill('123');

  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Unsaved changes' })).toBeVisible();
  await expect(total).toHaveValue('123');
  await expect(page.getByText('November 2026', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page).toHaveURL(/tab=plan&month=2026-11/);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('[data-slot="dialog-overlay"]')).toHaveCount(0);
  await expect(total).toHaveValue('123');

  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Unsaved changes' })).toBeVisible();
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(page).toHaveURL(/tab=plan&month=2026-10/);
  await expect(page.getByText('October 2026', { exact: true })).toBeVisible();
  await expect(total).toHaveValue('');
});

test('switching tabs in one month retains an unsaved Plan draft', async ({ page }) => {
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  const total = page.getByLabel('Total Budget');
  await total.fill('321');
  await page.getByRole('button', { name: 'Track', exact: true }).click();
  await expect(page).toHaveURL(/tab=track&month=2026-10/);
  await expect(total).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(/tab=plan&month=2026-10/);
  await expect(total).toHaveValue('321');
});

test('Forward asks before leaving a dirty Plan month and Cancel keeps the draft', async ({ page }) => {
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  await expect(page).toHaveURL(/tab=plan&month=2026-10/);
  await page.getByRole('button', { name: 'Next month' }).click();
  await expect(page).toHaveURL(/tab=plan&month=2026-11/);
  await page.goBack();
  await expect(page.getByText('October 2026', { exact: true })).toBeVisible();
  const total = page.getByLabel('Total Budget');
  await total.fill('456');

  await page.goForward();
  await expect(page.getByRole('heading', { name: 'Unsaved changes' })).toBeVisible();
  await expect(page.getByText('October 2026', { exact: true })).toBeVisible();
  await expect(total).toHaveValue('456');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page).toHaveURL(/tab=plan&month=2026-10/);
  await expect(total).toHaveValue('456');
});

test('a Plan draft remains protected after switching to Track in the same month', async ({ page }) => {
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  const total = page.getByLabel('Total Budget');
  await total.fill('789');
  await page.getByRole('button', { name: 'Track', exact: true }).click();
  await expect(page).toHaveURL(/tab=track&month=2026-10/);

  await page.getByRole('button', { name: 'Previous month' }).click();
  await expect(page.getByRole('heading', { name: 'Unsaved changes' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page).toHaveURL(/tab=track&month=2026-10/);
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  await expect(total).toHaveValue('789');
});

test('returning to the edited month closes the obsolete history confirmation', async ({ page }) => {
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  await expect(page.getByLabel('Total Budget')).toBeVisible();
  await page.getByRole('button', { name: 'Next month' }).click();
  const total = page.getByLabel('Total Budget');
  await expect(page).toHaveURL(/tab=plan&month=2026-11/);
  await total.fill('321');
  await expect(total).toHaveValue('321');
  await page.goBack();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.goForward();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page).toHaveURL(/tab=plan&month=2026-11/);
  await expect(total).toHaveValue('321');
});

test('leaving Budget from the sidebar requires confirmation and discards edits only on acceptance', async ({ page }) => {
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  const total = page.getByLabel('Total Budget');
  await total.fill('321');
  const dashboard = page.getByRole('button', { name: 'Dashboard', exact: true });
  await dashboard.click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(total).toHaveValue('321');
  await dashboard.click();
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(page).toHaveURL('/');
  await page.goBack();
  await expect(page).toHaveURL(/tab=plan&month=2026-10/);
  await expect(total).toHaveValue('');
});

test('browser Back to another app page asks before discarding a Budget plan', async ({ page }) => {
  // Use sidebar navigation to create real same-document history entries.
  await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
  await expect(page).toHaveURL('/');
  await page.getByRole('button', { name: 'Budget', exact: true }).click();
  await expect(page).toHaveURL(/\/budget\?tab=track&month=/);
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  const total = page.getByLabel('Total Budget');
  await total.fill('321');
  await expect(total).toHaveValue('321');
  await page.goBack();
  await expect(page).toHaveURL(/\/budget\?tab=track&month=/);
  await expect(total).toHaveCount(0);
  await page.goBack();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page).toHaveURL(/\/budget\?tab=track&month=/);
  await page.goBack();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(page).toHaveURL('/');
  await expect(page.getByRole('heading', { name: 'Budget', exact: true })).toHaveCount(0);
});
