import { test, expect } from '@playwright/test';
import { setupTestContext, mockCategorizationAPI, uploadFile, waitForUploadCompletion } from '../e2e/helpers/e2eHelpers';
import path from 'path';

test.describe('Transactions lifecycle E2E', () => {
  test.beforeEach(async ({ context }) => {
    await setupTestContext(context);
    await mockCategorizationAPI(context);
  });

  // CSV rows carry no LLM-extracted subtype, so each is stamped subtype_inferred (hard)
  // — the commit gate stays closed until every row's subtype + category are confirmed.
  // This exercises the full deterministic flow: upload -> review -> resolve each gate
  // -> commit -> transactions page. The LLM is mocked (empty categorization -> keyword
  // fallback), so no real model is involved.
  test('upload CSV → review → resolve every subtype gate → confirm → transactions page shows rows', async ({ page }) => {
    test.setTimeout(120000);
    await page.goto('/');
    const fixturePath = path.resolve(__dirname, '../fixtures/bank_clean.csv');
    await uploadFile(page, fixturePath);

    await waitForUploadCompletion(page, 30000);
    await expect(page.getByRole('heading', { name: /review/i })).toBeVisible({ timeout: 15000 });

    const confirmBtn = page.getByRole('button', { name: /confirm.*import/i });
    // Every CSV row carries subtype_inferred (hard) -> gate closed.
    await expect(confirmBtn).toBeVisible({ timeout: 5000 });
    await expect(confirmBtn).toBeDisabled();

    const editHeading = page.getByRole('heading', { name: 'Edit Transaction' });
    const rowCount = await page.locator('tbody tr').count();
    expect(rowCount).toBe(10);

    // Resolve each row: open its edit dialog (the first button is the review marker),
    // confirm the forced subtype + category pick, save. Picks are direction-based.
    for (let i = 0; i < rowCount; i++) {
      await page.locator('tbody tr').nth(i).locator('button').first().click();
      await expect(editHeading).toBeVisible({ timeout: 5000 });

      const type = await page.locator('#edit-type').inputValue();
      if (type === 'credit') {
        await page.locator('#edit-subtype').selectOption('income');
        await page.locator('#edit-category').selectOption('income');
      } else {
        await page.locator('#edit-subtype').selectOption('purchase');
        await page.locator('#edit-category').selectOption('groceries');
      }
      await page.getByRole('button', { name: 'Save' }).click();
      await expect(editHeading).not.toBeVisible({ timeout: 5000 });
    }

    // All hard reasons resolved -> gate opens.
    await expect(confirmBtn).toBeEnabled({ timeout: 5000 });
    await confirmBtn.click();
    await expect(page).toHaveURL(/\/$/);

    // Committed rows are visible on the transactions page.
    await page.goto('/transactions');
    // The loading/empty placeholder is also a visible table row. Wait for the
    // actual imported rows rather than sampling before store hydration finishes.
    await expect(page.locator('tbody tr')).toHaveCount(10);
  });

  test('search filters on transactions page', async ({ context, page }) => {
    await context.addInitScript(() => {
      window.localStorage.setItem('transaction-storage', JSON.stringify({
        state: {
          transactions: [
            { id: 't1', date: '2025-01-05', description: 'Salary Credit', amount: 50000, type: 'credit', transactionSubType: 'income', category: 'income', merchant: 'Employer', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank' },
            { id: 't2', date: '2025-01-10', description: 'Amazon Purchase', amount: 2500, type: 'debit', transactionSubType: 'purchase', category: 'shopping', merchant: 'Amazon', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank' },
          ],
        },
        version: 0,
      }));
    });

    await page.goto('/transactions');
    await expect(page.getByText('Salary Credit')).toBeVisible({ timeout: 10000 });

    const searchInput = page.getByPlaceholder(/search|filter/i);
    await expect(searchInput).toBeVisible({ timeout: 5000 });
    await searchInput.fill('Amazon');
    await expect(page.getByText('Amazon Purchase')).toBeVisible({ timeout: 5000 });
    await expect(page.getByText('Salary Credit')).not.toBeVisible({ timeout: 5000 });
  });
});

test.describe('Saved transaction editing', () => {
  test.beforeEach(async ({ context }) => {
    await setupTestContext(context);
    await mockCategorizationAPI(context);
  });

  test('shared transaction editor changes category', async ({ context, page }) => {
    await context.addInitScript(() => {
      window.localStorage.setItem('transaction-storage', JSON.stringify({
        state: {
          transactions: [
            {
              id: 't-cat-1',
              date: '2025-01-05',
              description: 'BigBasket Grocery',
              amount: 1500,
              type: 'debit', transactionSubType: 'purchase',
              category: 'other',
              merchant: 'BigBasket',              localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
              sourceType: 'bank',
            },
          ],
        },
        version: 0,
      }));
    });

    await page.goto('/transactions');
    await expect(page.getByText('BigBasket Grocery')).toBeVisible({ timeout: 10000 });

    await page.getByRole('button', { name: 'Edit BigBasket Grocery', exact: true }).click();
    await page.locator('#edit-category').selectOption('groceries');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(page.getByRole('table').getByText('Groceries', { exact: true })).toBeVisible();
    await expect(page.getByRole('table').getByText('Other', { exact: true })).toHaveCount(0);
  });

  test('category change persists after reload', async ({ context, page }) => {
    // Only seed localStorage if transaction-storage doesn't already exist,
    // so the Zustand-persisted category change survives page.reload().
    await context.addInitScript(() => {
      if (!window.localStorage.getItem('transaction-storage')) {
        window.localStorage.setItem('transaction-storage', JSON.stringify({
          state: {
            transactions: [
              {
                id: 't-cat-1',
                date: '2025-01-05',
                description: 'BigBasket Grocery',
                amount: 1500,
                type: 'debit', transactionSubType: 'purchase',
                category: 'other',
                merchant: 'BigBasket',                localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
                sourceType: 'bank',
              },
            ],
          },
          version: 0,
        }));
      }
    });

    await page.goto('/transactions');
    await expect(page.getByText('BigBasket Grocery')).toBeVisible({ timeout: 10000 });

    await page.getByRole('button', { name: 'Edit BigBasket Grocery', exact: true }).click();
    await page.locator('#edit-category').selectOption('groceries');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(page.getByRole('table').getByText('Groceries', { exact: true })).toBeVisible();

    // Reload and verify persistence
    await page.reload();
    await expect(page.getByText('BigBasket Grocery')).toBeVisible({ timeout: 10000 });
    await expect(page.getByRole('table').getByText('Groceries', { exact: true })).toBeVisible({ timeout: 5000 });
  });
});
