import { test, expect } from '@playwright/test';
import { setupTestContext } from './helpers/e2eHelpers';

test.describe('Budget calendar months in New York', () => {
  test.use({ timezoneId: 'America/New_York' });

  test.beforeEach(async ({ page, context }) => {
    await setupTestContext(context);
    await page.clock.setFixedTime(new Date('2026-03-15T12:00:00.000Z'));
  });

  test('March stays March in the picker and empty state across month navigation', async ({ page }) => {
    await page.goto('/budget?tab=track&month=2026-03');
    await expect(page.getByText('March 2026', { exact: true })).toBeVisible();
    await expect(page.getByText('No transactions or budget for March 2026.')).toBeVisible();

    await expect(async () => {
      if (new URL(page.url()).searchParams.get('month') === '2026-03') {
        await page.getByRole('button', { name: 'Previous month' }).click();
      }
      await expect(page).toHaveURL(/month=2026-02/, { timeout: 500 });
    }).toPass({ timeout: 5000 });
    await expect(page).toHaveURL(/month=2026-02/);
    await expect(page.getByText('February 2026', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Next month' }).click();
    await expect(page).toHaveURL(/month=2026-03/);
    await expect(page.getByText('March 2026', { exact: true })).toBeVisible();

    await page.goto('/budget?tab=track&month=2026-01');
    await expect(page.getByText('January 2026', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Previous month' }).click();
    await expect(page).toHaveURL(/month=2025-12/);
    await expect(page.getByText('December 2025', { exact: true })).toBeVisible();
  });

  test('invalid route month returns to current month with a notice', async ({ page }) => {
    await page.goto('/budget?tab=track&month=2026-13');
    await expect(page).toHaveURL(/month=2026-03/);
    await expect(page.getByText('March 2026', { exact: true })).toBeVisible();
    await expect(page.getByText('Invalid budget month in the link. Showing the current month.')).toBeVisible();
  });

  test('the selected March transaction appears in the March trend', async ({ page, context }) => {
    await context.addInitScript(() => {
      localStorage.setItem('transaction-storage', JSON.stringify({
        state: {
          transactions: [{
            id: 'march-groceries', date: '2026-03-10', description: 'March groceries',
            amount: 100, type: 'debit', sourceType: 'bank', transactionSubType: 'purchase',
            category: 'groceries', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
            isInternational: false,
          }],
          selectedIds: [], isCategorizing: false, categorizeProgress: '',
        },
        version: 4,
      }));
    });
    await page.goto('/budget?tab=track&month=2026-03');
    const row = page.getByText('Groceries', { exact: true }).locator('xpath=ancestor::div[contains(@class,"grid")][1]');
    await expect(row).toContainText('₹100');
    await expect(row.locator('svg circle').last()).toHaveAttribute('cy', '6');
  });
});

test('month controls respect the calendar limits and omit Current in the current month', async ({ page, context }) => {
  await setupTestContext(context);
  await page.goto('/budget?tab=track&month=0001-01');
  await expect(page.getByRole('button', { name: 'Previous month' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Next month' })).toBeEnabled();
  await page.goto('/budget?tab=track&month=9999-12');
  await expect(page.getByRole('button', { name: 'Next month' })).toBeDisabled();
  await page.getByRole('button', { name: 'Current', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Current', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Next month' })).toBeEnabled();
});
