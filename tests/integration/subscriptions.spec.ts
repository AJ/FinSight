import { test, expect } from '@playwright/test';
import { setupTestContext } from '../e2e/helpers/e2eHelpers';
import { bankRow, seedLedger } from '../e2e/helpers/uiFixtures';

test.describe('Subscriptions page', () => {
  test.beforeEach(async ({ context }) => {
    await setupTestContext(context);
  });

  test('no transactions shows upload prompt', async ({ page }) => {
    await page.goto('/subscriptions');
    await expect(page.getByText('Upload your first statement')).toBeVisible({ timeout: 10000 });
    // Should NOT show any subscription cards. Note: the empty-state prompt itself says
    // "detect recurring payments", so the negative must NOT match the word "recurring" —
    // match specific merchant names that only appear in actual subscription cards instead.
    await expect(page.getByText(/netflix|spotify/i)).not.toBeVisible({ timeout: 3000 });
  });

  test('inactive Netflix history keeps its INR price but contributes zero to the monthly total', async ({ context, page }) => {
    await page.clock.setFixedTime(new Date('2026-10-12T06:30:00Z'));
    await seedLedger(context, [2, 3, 4].map(month => bankRow({
      id: `netflix-${month}`, date: `2026-0${month}-05T06:30:00Z`,
      description: 'Netflix Subscription', merchant: 'Netflix', amount: 499, category: 'entertainment',
    })));
    await page.goto('/subscriptions');
    const card = page.locator('[data-slot="card"]').filter({ has: page.getByRole('heading', { name: /netflix/i }) });
    await expect(card).toContainText('₹499/month');
    await expect(card).toContainText('3 payments');
    await expect(card).toContainText('Missed');
    await expect(page.getByText('Monthly Total', { exact: true }).locator('..')).toHaveText('Monthly Total₹0');
    await expect(page.getByText(/upload your first statement/i)).toHaveCount(0);
  });

  test('older unclassified debits alone do not prove a subscription', async ({ context, page }) => {
    await context.addInitScript(() => {
      window.localStorage.setItem('transaction-storage', JSON.stringify({
        state: {
          transactions: [
            { id: 't1', date: '2026-04-05', description: 'Netflix Subscription', amount: -499, type: 'debit', category: 'entertainment', merchant: 'Netflix', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank' },
            { id: 't2', date: '2026-03-05', description: 'Netflix Subscription', amount: -499, type: 'debit', category: 'entertainment', merchant: 'Netflix', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank' },
            { id: 't3', date: '2026-02-05', description: 'Netflix Subscription', amount: -499, type: 'debit', category: 'entertainment', merchant: 'Netflix', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank' },
          ],
        },
        version: 0,
      }));
    });

    await page.goto('/subscriptions');
    await expect(page.getByRole('heading', { name: 'No recurring payments detected' })).toBeVisible();
    await expect(page.getByRole('heading', { name: /netflix/i })).toHaveCount(0);
  });

  test('rescanning a single purchase keeps the recurring total at zero', async ({ context, page }) => {
    await seedLedger(context, [bankRow({ description: 'Spotify', merchant: 'Spotify', amount: 119, category: 'entertainment' })]);

    await page.goto('/subscriptions');

    const rescanBtn = page.getByRole('button', { name: /rescan|scan|detect/i });
    await expect(rescanBtn).toBeVisible({ timeout: 5000 });
    await rescanBtn.click();
    await expect(page.getByRole('heading', { name: 'No recurring payments detected' })).toBeVisible();
    await expect(page.getByText('Monthly Total', { exact: true }).locator('..')).toHaveText('Monthly Total₹0');
  });
});
