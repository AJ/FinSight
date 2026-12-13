import { test, expect } from '@playwright/test';
import { setupTestContext } from '../e2e/helpers/e2eHelpers';
import { bankRow, seedLedger } from '../e2e/helpers/uiFixtures';

test.describe('Subscriptions discovery E2E', () => {
  test.beforeEach(async ({ context }) => {
    await setupTestContext(context);
  });

  test('three monthly Netflix purchases show the INR subscription and active total', async ({ context, page }) => {
    await page.clock.setFixedTime(new Date('2026-04-12T06:30:00Z'));
    await seedLedger(context, [2, 3, 4].map(month => bankRow({
      id: `netflix-${month}`, date: `2026-0${month}-05T06:30:00Z`,
      description: 'Netflix', merchant: 'Netflix', amount: 499, category: 'entertainment',
    })));
    await page.goto('/subscriptions');
    const card = page.locator('[data-slot="card"]').filter({ has: page.getByRole('heading', { name: /netflix/i }) });
    await expect(card).toContainText('₹499/month');
    await expect(card).toContainText('3 payments');
    await expect(card).not.toContainText('Missed');
    await expect(page.getByText('Monthly Total', { exact: true }).locator('..')).toHaveText('Monthly Total₹499');
    await expect(page.getByText(/upload your first statement/i)).toHaveCount(0);
  });

  test('no transactions shows empty state with upload prompt', async ({ page }) => {
    await page.goto('/subscriptions');
    // Match the empty state description specifically (not the sidebar button or upload dialog button)
    await expect(page.getByText('Upload your first statement to detect recurring payments')).toBeVisible({ timeout: 10000 });
    // Should NOT show subscription cards
    await expect(page.getByText(/netflix|spotify|monthly.*fee/i)).not.toBeVisible({ timeout: 3000 });
  });
});
