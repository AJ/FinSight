import { test, expect } from '@playwright/test';
import { setupTestContext } from '../e2e/helpers/e2eHelpers';
import { bankRow, cardRow, cardStatement, seedLedger } from '../e2e/helpers/uiFixtures';
import { TransactionType } from '@/models/TransactionType';

test.describe('Dashboard current presentation', () => {
  test.beforeEach(async ({ context }) => { await setupTestContext(context); });

  test('empty state offers upload without fabricated financial metrics', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Welcome to FinSight' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Upload Statement', exact: true })).toBeVisible();
    await expect(page.getByText('Net Cash Flow', { exact: true })).toHaveCount(0);
  });

  test('bank totals are exact, positive debit amounts remain payments and persist on reload', async ({ context, page }) => {
    await seedLedger(context, [
      bankRow({ id: 'salary', description: 'Salary', amount: 50000, type: TransactionType.Credit, category: 'income', transactionSubType: 'income' }),
      bankRow({ id: 'rent', description: 'Rent', amount: 15000, category: 'housing' }),
      cardRow({ amount: 9999 }),
    ]);
    await page.goto('/');
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      const amount = (label: string) => page.getByText(label, { exact: true }).locator('../..');
      await expect(amount('Inflow')).toContainText('₹50,000');
      await expect(amount('Outflow')).toContainText('₹15,000');
      await expect(amount('Net Cash Flow')).toContainText('₹35,000');
      await expect(page.getByText('Spending by Category', { exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Balances & Credit' })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Welcome to FinSight' })).toHaveCount(0);
    }
  });

  test('card-only records show card credit and spending without bank cash-flow totals', async ({ context, page }) => {
    await seedLedger(context, [cardRow()], [cardStatement]);
    await page.goto('/');
    await expect(page.getByRole('region', { name: 'Bank cash flow', exact: true })).toContainText('Import a bank statement');
    await expect(page.getByText('Net Cash Flow', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Inflow', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Recorded Credit Utilization', { exact: true })).toBeVisible();
    await expect(page.getByText('Spending by Category', { exact: true })).toBeVisible();
  });

  test('dashboard alias redirects to the canonical dashboard', async ({ page }) => {
    await page.goto('/dashboard');
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('heading', { name: 'Welcome to FinSight' })).toBeVisible();
  });
});
