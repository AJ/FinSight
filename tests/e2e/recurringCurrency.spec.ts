import { expect, test, type Page } from '@playwright/test';
import { setupTestContext } from './helpers/e2eHelpers';
import { bankRow, INR, seedLedger } from './helpers/uiFixtures';

const USD = { code: 'USD', symbol: '$', name: 'US Dollar' };

function monthly(merchant: string, currencies: typeof INR[], amounts = [100, 100, 100], start = 7) {
  return currencies.map((localCurrency, i) => bankRow({
    id: `${merchant}-${i}`, merchant, description: merchant, category: 'utilities',
    date: new Date(Date.UTC(2026, start + i, 10)).toISOString(), localCurrency, amount: amounts[i],
  }));
}

async function openSubscriptions(page: Page, expected: string) {
  await page.goto('/dashboard');
  const summary = page.locator('[data-slot="card"]').filter({
    has: page.getByRole('heading', { name: 'Recurring Payments', exact: true }),
  });
  await expect(summary).toContainText(expected);
  await summary.getByRole('button', { name: 'View All' }).click();
  await expect(page).toHaveURL(/\/subscriptions$/);
  await expect(page.getByText('Monthly Total', { exact: true }).locator('..').getByText(expected, { exact: true })).toBeVisible();
  if (expected === 'Not available') await expect(page.getByText(/Monthly total unavailable/)).toBeVisible();
}

test.beforeEach(async ({ page, context }) => {
  await setupTestContext(context);
  await page.clock.setFixedTime(new Date('2026-10-28T06:30:00Z'));
});

test('USD latest charge and average retain their currency alongside an inactive INR subscription', async ({ page, context }) => {
  await seedLedger(context, [
    ...monthly('Cloud Music', [USD, USD, USD], [97, 100, 103]),
    ...monthly('Old Broadband', [INR, INR, INR], [80, 80, 80], 0),
  ]);
  await openSubscriptions(page, '$103');
  await expect(page.getByText(/\$103\/month total/)).toBeVisible();
  await expect(page.getByText('$103/month', { exact: true })).toBeVisible();
  await expect(page.getByText('Avg: $100', { exact: true })).toBeVisible();
  await expect(page.getByText('₹80/month', { exact: true })).toBeVisible();
});

test('mixed active subscriptions retain separate prices and recover a total after exclusion', async ({ page, context }) => {
  await seedLedger(context, [...monthly('Cloud Music', [USD, USD, USD]), ...monthly('Home Broadband', [INR, INR, INR])]);
  await openSubscriptions(page, 'Not available');
  await expect(page.getByText(/Cannot combine billed currencies/)).toBeVisible();
  await expect(page.getByText(/₹200|\$200/)).toHaveCount(0);
  await expect(page.getByText('$100/month', { exact: true })).toBeVisible();
  const domestic = page.locator('[data-slot="card"]').filter({ hasText: '₹100/month' });
  await domestic.getByRole('button', { name: 'Not Recurring' }).click();
  await expect(page.getByText(/\$100\/month total/)).toBeVisible();
  await expect(page.getByText('Monthly Total', { exact: true }).locator('..')).toHaveText('Monthly Total$100');
});

test('one merchant with incompatible billed currencies has no combined price or average', async ({ page, context }) => {
  await seedLedger(context, monthly('Cloud Music', [USD, INR, USD], [97, 100, 103]));
  await openSubscriptions(page, 'Not available');
  const card = page.locator('[data-slot="card"]').filter({ has: page.getByRole('heading', { name: /cloud music/i }) });
  await expect(card).toContainText('Not available');
  await expect(card).toContainText('Cannot combine billed currencies');
  await expect(card).not.toContainText(/Avg:|₹103|\$103/);
});
