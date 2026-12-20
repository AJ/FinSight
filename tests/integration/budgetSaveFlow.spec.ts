import { test, expect } from '@playwright/test';
import { clearAllStorage, getLocalStorage } from '@tests/utils/storageHelpers';
import { setupTestContext, freezeBrowserDate } from '@tests/e2e/helpers/e2eHelpers';

test.describe('Budget Save/Edit Flow', () => {
  test.beforeEach(async ({ context }) => {
    await clearAllStorage(context);
    await setupTestContext(context);
  });

  test('save a new budget from scratch', async ({ page }) => {
    await page.goto('/budget?tab=plan&month=2026-04');

    // Wait for the plan tab to render
    await expect(page.getByLabel('Total Budget', { exact: true })).toBeVisible({ timeout: 10000 });

    // Find the total budget income input and fill it
    const incomeInput = page.getByLabel('Total Budget');
    await incomeInput.fill('50000');

    // The Save button should be disabled until categories exist.
    // We need to add at least one category row via Template or Add.
    // Use the Template dropdown to populate categories.
    const templateButton = page.getByRole('button', { name: /template/i });
    await templateButton.click();

    // Select the 50/30/20 template option
    const templateOption = page.getByText('50/30/20 (Needs/Wants/Saves)');
    await templateOption.click();

    // Verify category rows appeared
    await expect(page.getByText('Groceries')).toBeVisible({ timeout: 5000 });

    // Click Save
    const saveButton = page.getByRole('button', { name: /save/i });
    await expect(saveButton).toBeEnabled({ timeout: 5000 });
    await saveButton.click();

    // Verify localStorage updated with the period
    const stored = await getLocalStorage(page, 'budget-storage') as {
      state: { periods: Record<string, unknown> };
    } | null;
    expect(stored).not.toBeNull();
    expect(stored!.state.periods).toHaveProperty('2026-04');
  });

  test('edit existing budget', async ({ page, context }) => {
    // Seed budget-storage via addInitScript so it survives the clearAllStorage wipe
    await context.addInitScript(() => {
      window.localStorage.setItem('budget-storage', JSON.stringify({
        state: {
          periods: {
            '2026-04': {
              month: '2026-04',
              income: 50000,
              allocations: [{ categoryId: 'groceries', amount: 10000 }],
              hiddenCategories: [],
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          },
          notifications: { dismissedNoBudget: null, dismissedEOM: null },
        },
        version: 0,
      }));
    });

    await page.goto('/budget?tab=plan&month=2026-04');
    await expect(page.getByLabel('Total Budget', { exact: true })).toBeVisible({ timeout: 10000 });

    // Verify the income input shows 50000
    const incomeInput = page.getByLabel('Total Budget');
    await expect(incomeInput).toHaveValue('50000');

    // Verify groceries row is visible with its amount
    await expect(page.getByText('Groceries')).toBeVisible();

    // Change income to 60000
    await incomeInput.fill('60000');

    // Click Save
    const saveButton = page.getByRole('button', { name: /save/i });
    await expect(saveButton).toBeEnabled({ timeout: 5000 });
    await saveButton.click();

    // Verify localStorage updated
    const stored = await getLocalStorage(page, 'budget-storage') as {
      state: { periods: Record<string, { income: number }> };
    } | null;
    expect(stored).not.toBeNull();
    expect(stored!.state.periods['2026-04'].income).toBe(60000);
  });

  test('a rejected Budget write keeps the edit available for retry and reload', async ({ page, context }) => {
    await context.addInitScript(() => {
      if (localStorage.getItem('budget-storage')) return;
      localStorage.setItem('budget-storage', JSON.stringify({ state: {
        periods: { '2026-04': { month: '2026-04', income: 1000,
          allocations: [{ categoryId: 'groceries', amount: 500 }], hiddenCategories: [],
          createdAt: '2026-04-01T00:00:00.000Z', updatedAt: '2026-04-01T00:00:00.000Z' } },
        notifications: { dismissedNoBudget: null, dismissedEOM: null },
      }, version: 0 }));
    });
    await page.goto('/budget?tab=plan&month=2026-04');
    const input = page.getByLabel('Total Budget');
    const save = page.getByRole('button', { name: 'Save', exact: true });
    await expect(input).toHaveValue('1000');
    await expect(async () => {
      await input.fill('1500');
      await expect(save).toBeEnabled({ timeout: 500 });
    }).toPass({ timeout: 5000 });

    await page.evaluate(() => {
      const originalSetItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (this === localStorage && key === 'budget-storage' &&
            sessionStorage.getItem('e09-reject-budget-write') === 'yes') {
          throw new DOMException('Budget write rejected', 'QuotaExceededError');
        }
        return originalSetItem.call(this, key, value);
      };
      sessionStorage.setItem('e09-reject-budget-write', 'yes');
    });

    await save.click();
    await expect(page.getByText('Could not save this budget in browser storage.', { exact: false })).toBeVisible();
    await expect(input).toHaveValue('1500');
    await expect(save).toBeEnabled();
    expect((await getLocalStorage(page, 'budget-storage') as {
      state: { periods: Record<string, { income: number }> };
    }).state.periods['2026-04'].income).toBe(1000);

    await page.evaluate(() => sessionStorage.removeItem('e09-reject-budget-write'));
    await save.click();
    await expect(page.getByText('Budget for 2026-04 saved')).toBeVisible();
    expect((await getLocalStorage(page, 'budget-storage') as {
      state: { periods: Record<string, { income: number }> };
    }).state.periods['2026-04'].income).toBe(1500);
    await page.reload();
    await page.goto('/budget?tab=plan&month=2026-04');
    await expect(page.getByLabel('Total Budget')).toHaveValue('1500');
  });

  test('a reset after a rejected save drops allocations from the failed plan', async ({ page }) => {
    await page.goto('/budget?tab=plan&month=2026-04');
    const total = page.getByLabel('Total Budget');
    const save = page.getByRole('button', { name: 'Save', exact: true });
    const add = page.getByRole('button', { name: 'Add', exact: true });
    await total.fill('1000');
    await add.click();
    await page.getByRole('menuitem', { name: 'Groceries', exact: true }).click();
    await page.getByLabel('Budget for Groceries').fill('800');
    await page.evaluate(() => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (this === localStorage && key === 'budget-storage') {
          Storage.prototype.setItem = write;
          throw new DOMException('Budget write rejected', 'QuotaExceededError');
        }
        return write.call(this, key, value);
      };
    });
    await save.click();
    await expect(page.getByText(/Could not save this budget/)).toBeVisible();
    await page.getByRole('button', { name: 'Reset', exact: true }).click();
    await expect(page.getByLabel('Budget for Groceries')).toHaveCount(0);

    await total.fill('500');
    await add.click();
    await page.getByRole('menuitem', { name: 'Dining', exact: true }).click();
    await page.getByLabel('Budget for Dining').fill('250');
    await save.click();
    await expect(page.getByText('Budget for 2026-04 saved')).toBeVisible();

    await page.goto('/budget?tab=plan&month=2026-04');
    await expect(total).toHaveValue('500');
    await expect(page.getByLabel('Budget for Dining')).toHaveValue('250');
    await expect(page.getByLabel('Budget for Groceries')).toHaveCount(0);

    await page.getByRole('button', { name: 'Next month' }).click();
    await expect(page.getByLabel('Budget for Dining')).toHaveValue('250');
    await expect(total).toHaveValue('');
    await page.getByRole('button', { name: 'Next month' }).click();
    await expect(page).toHaveURL(/month=2026-06/);
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('template application', async ({ page }) => {
    await page.goto('/budget?tab=plan&month=2026-04');
    await expect(page.getByLabel('Total Budget', { exact: true })).toBeVisible({ timeout: 10000 });

    // Set income first (template requires income or median)
    const incomeInput = page.getByLabel('Total Budget');
    await incomeInput.fill('50000');

    // Open the Template dropdown
    const templateButton = page.getByRole('button', { name: /template/i });
    await templateButton.click();

    // Select 50/30/20
    const templateOption = page.getByText('50/30/20 (Needs/Wants/Saves)');
    await templateOption.click();

    // Verify category rows appeared with amounts (Groceries is a default Needs category)
    await expect(page.getByText('Groceries')).toBeVisible({ timeout: 5000 });

    await expect(page.getByLabel('Budget for Groceries')).toHaveValue('6250');
    await expect(page.getByLabel('Budget for Dining')).toHaveValue('5000');

    // Click Save
    const saveButton = page.getByRole('button', { name: /save/i });
    await expect(saveButton).toBeEnabled({ timeout: 5000 });
    await saveButton.click();

    // Verify localStorage
    const stored = await getLocalStorage(page, 'budget-storage') as {
      state: { periods: Record<string, { income: number; allocations: { categoryId: string; amount: number }[] }> };
    } | null;
    expect(stored).not.toBeNull();
    expect(stored!.state.periods['2026-04'].income).toBe(50000);
    const allocations = stored!.state.periods['2026-04'].allocations;
    expect(allocations).toHaveLength(8);
    expect(Object.fromEntries(allocations.map(({ categoryId, amount }) => [categoryId, amount]))).toEqual({
      housing: 6250, groceries: 6250, utilities: 6250, transportation: 6250,
      dining: 5000, entertainment: 5000, shopping: 5000, investment: 10000,
    });
  });

  test('suggests a previous budget without applying it or saving the new month automatically', async ({ page, context }) => {
    // Seed budget for 2026-04 via addInitScript so it survives navigation
    await context.addInitScript(() => {
      window.localStorage.setItem('budget-storage', JSON.stringify({
        state: {
          periods: {
            '2026-04': {
              month: '2026-04',
              income: 50000,
              allocations: [{ categoryId: 'groceries', amount: 15000 }],
              hiddenCategories: [],
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          },
          notifications: { dismissedNoBudget: null, dismissedEOM: null },
        },
        version: 0,
      }));
    });

    // Navigate to May 2026 plan tab — carry-forward loads April's state
    await page.goto('/budget?tab=plan&month=2026-05');
    await expect(page.getByLabel('Total Budget', { exact: true })).toBeVisible({ timeout: 10000 });

    // Previous category allocations remain a draft; the total is chosen explicitly.
    const incomeInput = page.getByLabel('Total Budget');
    await expect(incomeInput).toHaveValue('');
    await expect(page.getByText('Average of saved budgets in 1 month: Apr 2026.', { exact: false })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Template', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: /Use suggested/ }).click();
    await expect(incomeInput).toHaveValue('50000');

    const stored = await getLocalStorage(page, 'budget-storage') as {
      state: { periods: Record<string, { income: number }> };
    };
    expect(stored.state.periods['2026-05']).toBeUndefined();
    expect(stored.state.periods['2026-04'].income).toBe(50000);

    // Verify groceries is carried forward with its amount
    await expect(page.getByText('Groceries')).toBeVisible();
  });

  test('auto-fill populates allocations from transaction history', async ({ page, context }) => {
    // Keep the browser clock and saved history aligned, without future-dated rows.
    await freezeBrowserDate(context, '2026-04-30T12:00:00');
    const now = new Date(2026, 3, 30, 12);
    const months = [
      new Date(now.getFullYear(), now.getMonth() - 2, 15),
      new Date(now.getFullYear(), now.getMonth() - 1, 15),
      new Date(now.getFullYear(), now.getMonth(), 15),
    ];
    const transactions = months.flatMap((m, mi) => [
      {
        id: `groceries-${mi}`,
        date: m.toISOString(),
        description: `Groceries ${mi}`,
        amount: 8000 + mi * 100,
        type: 'debit',
        transactionSubType: 'purchase',
        sourceType: 'bank',
        category: 'groceries',
        localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
        isInternational: false,
      },
      {
        id: `dining-${mi}`,
        date: m.toISOString(),
        description: `Dining ${mi}`,
        amount: 3000 + mi * 50,
        type: 'debit',
        transactionSubType: 'purchase',
        sourceType: 'bank',
        category: 'dining',
        localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
        isInternational: false,
      },
      {
        id: `grocery-refund-${mi}`, date: m.toISOString(), description: 'Grocery refund',
        amount: 4000, type: 'credit', transactionSubType: 'refund', sourceType: 'bank', category: 'groceries',
        localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, isInternational: false,
      },
    ]);

    const txStorage = JSON.stringify({
      state: { transactions, selectedIds: [], isCategorizing: false, categorizeProgress: '' },
      version: 4,
    });

    // Seed via addInitScript so data survives clearAllStorage's wipe
    await context.addInitScript((txData: string) => {
      window.localStorage.setItem('transaction-storage', txData);
    }, txStorage);

    await page.goto('/budget?tab=plan&month=2026-04');
    await expect(page.getByLabel('Total Budget', { exact: true })).toBeVisible({ timeout: 10000 });

    // Only Feb/Mar precede April: (7000 + 7150) / 2 = 7075; April's rows are excluded.
    await expect(page.getByText('Average of recorded budget activity in 2 months: Feb 2026, Mar 2026.', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: /Use suggested/ }).click();
    await expect(page.getByLabel('Total Budget')).toHaveValue('7075');

    // A user-entered budget replaces the suggestion and is the amount Auto-fill distributes.
    const incomeInput = page.getByLabel('Total Budget');
    await incomeInput.fill('50000');

    // Click Auto-fill
    const autoFillBtn = page.getByRole('button', { name: /auto-fill/i });
    await autoFillBtn.click();

    // Verify category rows appeared with allocations
    await expect(page.getByText('Groceries')).toBeVisible({ timeout: 5000 });

    // Verify the allocated summary shows something
    await expect(page.getByText(/Allocated:/)).toBeVisible();

    // Save and verify localStorage
    const saveButton = page.getByRole('button', { name: /save/i });
    await expect(saveButton).toBeEnabled({ timeout: 5000 });
    await saveButton.click();

    const stored = await getLocalStorage(page, 'budget-storage') as {
      state: { periods: Record<string, { allocations: { categoryId: string; amount: number }[] }> };
    } | null;
    expect(stored).not.toBeNull();
    const period = stored!.state.periods['2026-04'];
    expect(period).toBeDefined();
    expect(period.allocations.length).toBeGreaterThan(0);
    // Only February/March contribute: net grocery median 4050, dining 3025.
    // Whole-unit allocation of 50k across 7075 historical spending: 28622 / 21378.
    expect(Object.fromEntries(period.allocations.map(a => [a.categoryId, a.amount]))).toEqual({ groceries: 28622, dining: 21378 });
    expect(period.allocations.reduce((sum, a) => sum + a.amount, 0)).toBe(50000);
  });
});
