import { test, expect } from '@playwright/test';
import { setupTestContext } from '../e2e/helpers/e2eHelpers';
import { bankRow, cardRow, seedLedger } from '../e2e/helpers/uiFixtures';

test.describe('Transactions current UI', () => {
  test.beforeEach(async ({ context }) => { await setupTestContext(context); });

  test('empty ledger renders its placeholder row', async ({ page }) => {
    await page.goto('/transactions');
    await expect(page.getByText('No transactions yet', { exact: true })).toBeVisible();
    await expect(page.locator('tbody tr')).toHaveCount(1);
  });

  test('search includes matching rows, excludes others and recovers after no matches', async ({ context, page }) => {
    await seedLedger(context, [bankRow(), cardRow({ id: 'amazon', description: 'Amazon Purchase', merchant: 'Amazon', category: 'shopping', amount: 2500 })]);
    await page.goto('/transactions');
    await expect(page.locator('tbody tr')).toHaveCount(2);
    const search = page.getByPlaceholder('Search descriptions...');
    await search.fill('Amazon');
    await expect(page.getByText('Amazon Purchase', { exact: true })).toBeVisible();
    await expect(page.getByText('Market purchase', { exact: true })).toHaveCount(0);
    await search.fill('ZZZZNONEXISTENT');
    await expect(page.getByText('No transactions match your filters', { exact: true })).toBeVisible();
    await expect(page.locator('tbody tr')).toHaveCount(1);
    await search.clear();
    await expect(page.locator('tbody tr')).toHaveCount(2);
    await expect(page.getByText('Market purchase', { exact: true })).toBeVisible();
  });

  test('category and source filters intersect without changing saved data', async ({ context, page }) => {
    await seedLedger(context, [bankRow(), cardRow({ description: 'Card groceries' }), cardRow({ id: 'dining', description: 'Card dinner', category: 'dining' })]);
    await page.goto('/transactions');
    await page.getByRole('combobox').filter({ hasText: 'All Categories' }).click();
    await page.getByRole('option', { name: 'Groceries', exact: true }).click();
    await expect(page.locator('tbody tr')).toHaveCount(2);
    await expect(page.getByText('Card dinner', { exact: true })).toHaveCount(0);
    await page.getByRole('combobox').filter({ hasText: 'All Sources' }).click();
    await page.getByRole('option', { name: 'Credit Card', exact: true }).click();
    await expect(page.locator('tbody tr')).toHaveCount(1);
    await expect(page.getByText('Card groceries', { exact: true })).toBeVisible();
    await expect(page.getByText('Market purchase', { exact: true })).toHaveCount(0);
    const rows = await page.evaluate(() => JSON.parse(localStorage.getItem('transaction-storage') ?? 'null').state.transactions);
    expect(rows.map((row: { id: string }) => row.id)).toEqual(['bank-purchase', 'card-purchase', 'dining']);
  });
});
