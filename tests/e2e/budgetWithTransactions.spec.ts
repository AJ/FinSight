import { test, expect } from '@playwright/test';
import { clearAllStorage } from '@tests/utils/storageHelpers';
import { setupTestContext } from '@tests/e2e/helpers/e2eHelpers';

/**
 * Build a transaction-storage payload that the Zustand persist middleware
 * can hydrate on page load. The Transaction model rehydrates from JSON
 * via Transaction.fromJSON(), which expects `category` as a category ID string.
 */
/**
 * Seed transactions via context.addInitScript so they're available
 * immediately on navigation (avoids SecurityError from about:blank).
 */
async function seedTransactions(context: import('@playwright/test').BrowserContext) {
  const now = new Date('2026-04-10T12:00:00.000Z');
  const transactions = [
    {
      id: 't1',
      date: now.toISOString(),
      description: 'Big Basket',
      amount: 2500,
      type: 'debit',
      sourceType: 'bank',
      transactionSubType: 'purchase',
      category: 'groceries',
      localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      isInternational: false,
    },
    {
      id: 't2',
      date: now.toISOString(),
      description: 'Swiggy',
      amount: 800,
      type: 'debit',
      sourceType: 'bank',
      transactionSubType: 'purchase',
      category: 'dining',
      localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      isInternational: false,
    },
    {
      id: 't3',
      date: now.toISOString(),
      description: 'Uber Ride',
      amount: 350,
      type: 'debit',
      sourceType: 'bank',
      transactionSubType: 'purchase',
      category: 'transportation',
      localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      isInternational: false,
    },
  ];

  const payload = JSON.stringify({
    state: { transactions, selectedIds: [], isCategorizing: false, categorizeProgress: '' },
    version: 4,
  });

  await context.addInitScript((data: string) => {
    localStorage.setItem('transaction-storage', data);
  }, payload);
}

test.describe('Budget With Transactions', () => {
  test.beforeEach(async ({ context, page }) => {
    await page.clock.setFixedTime(new Date('2026-04-15T12:00:00.000Z'));
    await clearAllStorage(context);
    await setupTestContext(context);
  });

  test('Track tab shows spending rows when transactions exist', async ({ page, context }) => {
    await seedTransactions(context);
    await page.goto('/budget');

    // Track tab is the default. The spending table should show category rows.
    // Unallocated categories remain visible for nonzero net activity.
    // Our transactions should produce spending for groceries, dining, transportation.
    await expect(page.getByText('Groceries')).toBeVisible();
    await expect(page.getByText('Dining')).toBeVisible();
    await expect(page.getByText('Transportation')).toBeVisible();
  });

  test('Status heading aligns with row badges at wide and narrow widths', async ({ page, context }) => {
    await seedTransactions(context);
    await page.goto('/budget?tab=track&month=2026-04');
    const heading = page.getByText('Status', { exact: true });
    const groceriesRow = page.getByText('Groceries', { exact: true })
      .locator('xpath=ancestor::div[contains(@class,"grid")][1]');
    const badge = groceriesRow.getByText('No budget', { exact: true });
    for (const width of [1440, 800]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(heading).toBeVisible();
      await expect(badge).toBeVisible();
      const headerBox = await heading.boundingBox();
      const badgeBox = await badge.boundingBox();
      expect(headerBox).not.toBeNull();
      expect(badgeBox).not.toBeNull();
      const headerCenter = headerBox!.x + headerBox!.width / 2;
      const badgeCenter = badgeBox!.x + badgeBox!.width / 2;
      expect(Math.abs(headerCenter - badgeCenter)).toBeLessThan(2);
    }
  });

  test('historical and current Budget highlights state measured use without a forecast', async ({ page, context }) => {
    await context.addInitScript(() => {
      const currency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
      const transactions = ['2026-03-10', '2026-04-10'].map(date => ({
        id: `groceries-${date}`, date, description: 'Groceries', amount: 840,
        type: 'debit', sourceType: 'bank', transactionSubType: 'purchase',
        category: 'groceries', localCurrency: currency, isInternational: false,
      }));
      const periods = Object.fromEntries(['2026-03', '2026-04'].map(month => [month, {
        month, income: 1000, allocations: [{ categoryId: 'groceries', amount: 1000 }],
        hiddenCategories: [], createdAt: `${month}-01T00:00:00.000Z`,
        updatedAt: `${month}-01T00:00:00.000Z`,
      }]));
      localStorage.setItem('transaction-storage', JSON.stringify({
        state: { transactions, selectedIds: [], isCategorizing: false, categorizeProgress: '' }, version: 4,
      }));
      localStorage.setItem('budget-storage', JSON.stringify({ state: {
        periods, notifications: { dismissedNoBudget: null, dismissedEOM: null },
      }, version: 0 }));
    });
    for (const month of ['2026-03', '2026-04']) {
      await page.goto(`/budget?tab=track&month=${month}`);
      await expect(page.getByText('Groceries: 84% of budget used', { exact: true })).toBeVisible();
      await expect(page.getByText(/likely to exceed|on track at/i)).toHaveCount(0);
    }
  });

  test('Track uses a classified investment debit without counting a redemption', async ({ page, context }) => {
    await context.addInitScript(() => {
      const currency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
      const transactions = [
        { id: 'investment-debit', date: '2026-04-10T12:00:00.000Z', description: 'Fund purchase',
          amount: 100, type: 'debit', sourceType: 'bank', transactionSubType: 'investment',
          category: 'investment', localCurrency: currency, isInternational: false },
        { id: 'investment-redemption', date: '2026-04-11T12:00:00.000Z', description: 'Fund redemption',
          amount: 40, type: 'credit', sourceType: 'bank', transactionSubType: 'investment',
          category: 'investment', localCurrency: currency, isInternational: false },
      ];
      localStorage.setItem('transaction-storage', JSON.stringify({
        state: { transactions, selectedIds: [], isCategorizing: false, categorizeProgress: '' }, version: 4,
      }));
      localStorage.setItem('budget-storage', JSON.stringify({ state: {
        periods: { '2026-04': { month: '2026-04', income: 150,
          allocations: [{ categoryId: 'investment', amount: 150 }], hiddenCategories: [],
          createdAt: '2026-04-01T00:00:00.000Z', updatedAt: '2026-04-01T00:00:00.000Z' } },
        notifications: { dismissedNoBudget: null, dismissedEOM: null },
      }, version: 0 }));
    });
    await page.goto('/budget?tab=track&month=2026-04');
    const investment = page.getByText('Investment', { exact: true })
      .locator('xpath=ancestor::div[contains(@class,"grid")][1]');
    await expect(investment).toContainText('₹100');
    await expect(investment).toContainText('₹50');
    await expect(page.getByText('Used', { exact: true })).toHaveCount(2);
  });

  test('Track shows signed net refunds and hides only unallocated zero-net categories', async ({ page, context }) => {
    await context.addInitScript(() => {
      const currency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
      const transaction = (id: string, date: string, category: string, amount: number, type: 'debit' | 'credit') => ({
        id, date, description: `${category} ${type}`, amount, type, sourceType: 'bank',
        transactionSubType: type === 'credit' ? 'refund' : 'purchase', category,
        localCurrency: currency, isInternational: false,
      });
      const transactions = [
        transaction('refund-only', '2026-04-10', 'groceries', 100, 'credit'),
        transaction('partial-purchase', '2026-05-10', 'dining', 250, 'debit'),
        transaction('partial-refund', '2026-05-11', 'dining', 100, 'credit'),
        transaction('zero-purchase', '2026-06-10', 'transportation', 100, 'debit'),
        transaction('zero-refund', '2026-06-11', 'transportation', 100, 'credit'),
        transaction('allocated-refund', '2026-07-10', 'shopping', 100, 'credit'),
      ];
      localStorage.setItem('transaction-storage', JSON.stringify({
        state: { transactions, selectedIds: [], isCategorizing: false, categorizeProgress: '' }, version: 4,
      }));
      localStorage.setItem('budget-storage', JSON.stringify({
        state: {
          periods: {
            '2026-07': {
              month: '2026-07', income: 200, allocations: [{ categoryId: 'shopping', amount: 200 }],
              hiddenCategories: [], createdAt: '2026-07-01T00:00:00.000Z', updatedAt: '2026-07-01T00:00:00.000Z',
            },
          },
          notifications: { dismissedNoBudget: null, dismissedEOM: null },
        },
        version: 0,
      }));
    });

    await page.goto('/budget?tab=track&month=2026-04');
    const groceries = page.getByText('Groceries', { exact: true }).locator('xpath=ancestor::div[contains(@class,"grid")][1]');
    await expect(groceries).toContainText('-₹100');
    await expect(page.getByRole('button', { name: 'Edit budget' })).toHaveCount(0);
    await expect(groceries).toContainText('No budget');
    await expect(page.locator('[data-slot="card-content"]').filter({ has: page.getByText('April 2026', { exact: true }) })).toContainText('-₹100');

    await page.goto('/budget?tab=track&month=2026-05');
    const dining = page.getByText('Dining', { exact: true }).locator('xpath=ancestor::div[contains(@class,"grid")][1]');
    await expect(dining).toContainText('₹150');
    await expect(page.locator('[data-slot="card-content"]').filter({hasText:'Balance'})).toContainText('—');
    await expect(dining).toContainText('No budget');

    await page.goto('/budget?tab=track&month=2026-06');
    await expect(page.getByText('No net budget activity to show for this month.')).toBeVisible();
    await expect(page.getByText('Transportation', { exact: true })).toHaveCount(0);

    await page.goto('/budget?tab=track&month=2026-07');
    const shopping = page.getByText('Shopping', { exact: true }).locator('xpath=ancestor::div[contains(@class,"grid")][1]');
    await expect(shopping).toContainText('-₹100');
    await expect(shopping).toContainText('₹300');
    await expect(page.locator('[data-slot="card-content"]').filter({ has: page.getByText('July 2026', { exact: true }) })).toContainText('-₹100');
  });

  test('Info banner shows when transactions exist but no budget', async ({ page, context }) => {
    await seedTransactions(context);
    await page.goto('/budget');

    // The BudgetInfoBanner should be visible since there are transactions but no budget.
    await expect(page.getByText('no budget has been set for this month')).toBeVisible();
    // The "Set Budget" button inside the banner should be visible.
    await expect(page.getByRole('button', { name: /set budget/i })).toBeVisible();
  });

  test('Budget can be created after seeing spending', async ({ page, context }) => {
    await seedTransactions(context);
    await page.goto('/budget');

    // Verify we're on Track tab and see the info banner.
    await expect(page.getByText('no budget has been set for this month')).toBeVisible();

    // Click "Set Budget" in the info banner.
    await page.getByRole('button', { name: /set budget/i }).click();

    // Should now be on the Plan tab. Verify by checking for Total Budget label.
    await expect(page.getByLabel('Total Budget', { exact: true })).toBeVisible();

    // Set a budget.
    const budgetInput = page.getByLabel('Total Budget');
    await budgetInput.fill('50000');

    // Apply a template to create category allocations.
    await page.getByRole('button', { name: /template/i }).click();
    await page.getByText('50/30/20').click();

    // Save.
    await page.getByRole('button', { name: /save/i }).click();

    // Switch back to Track tab.
    await page.getByRole('button', { name: 'Track' }).click();

    // The summary cards should now show budget data.
    await expect(page.getByText('Budgeted')).toBeVisible();
    // The "No Budget" indicator should be gone — the Budgeted card should show
    // an actual value instead of the em-dash placeholder.
    await expect(page.getByText('No Budget')).not.toBeVisible();
    // Verify the Balance card is visible (confirming budget data rendered).
    await expect(page.getByText('Balance')).toBeVisible();
  });

  test('dashboard notification with transactions but no budget', async ({ page, context }) => {
    await seedTransactions(context);
    await page.goto('/');

    // Wait for dashboard to render the data view
    await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible({ timeout: 10000 });

    // The budget notification banner should be visible since no budget is set
    const noBudgetText = page.getByText(/no budget for/i);
    await expect(noBudgetText).toBeVisible({ timeout: 10000 });

    // Click "Set one up" to navigate to budget plan page
    const actionButton = page.getByRole('button', { name: /set one up/i });
    await actionButton.click();

    // Verify navigation to budget plan page
    await expect(page).toHaveURL(/\/budget/, { timeout: 10000 });
    await expect(page).toHaveURL(/tab=plan/, { timeout: 5000 });

    // Total Budget input should be visible
    await expect(page.getByLabel('Total Budget', { exact: true })).toBeVisible();
  });
});

test('Track and Plan use the billed base currency and disclose exclusions by month', async ({page, context}) => {
  await setupTestContext(context);
  await context.addInitScript(() => {
    const INR = {code:'INR', symbol:'₹', name:'Indian Rupee'};
    const USD = {code:'USD', symbol:'$', name:'US Dollar'};
    const transactions = ['2026-03-15','2026-04-15','2026-05-15'].map((date,i) => ({
      id:String(i), date, description:'Market', amount:20, category:'groceries', type:'debit',
      transactionSubType:'purchase', sourceType:'bank', localCurrency:USD, isInternational:false,
    }));
    localStorage.setItem('transaction-storage', JSON.stringify({version:4, state:{transactions:[
      ...transactions, {...transactions[1],id:'billed-inr',amount:1750,localCurrency:INR,
        isInternational:true,originalAmount:20,originalCurrency:USD},
    ]}}));
    localStorage.setItem('budget-storage', JSON.stringify({version:0,state:{
      periods:{'2026-04':{month:'2026-04',income:1750,allocations:[{categoryId:'groceries',amount:1750}],
        hiddenCategories:[],createdAt:'2026-04-01',updatedAt:'2026-04-01'}},
      notifications:{dismissedNoBudget:null,dismissedEOM:null}
    }}));
  });
  await page.goto('/budget?tab=track&month=2026-04');
  await expect(page.getByText('Fully Used',{exact:true})).toBeVisible();
  await expect(page.getByText(/1 transaction billed in USD/, {exact:false}).first()).toBeVisible();
  await expect(page.locator('[data-slot="card-content"]').filter({hasText:'April 2026'})).toContainText('₹1,750*');
  await page.getByRole('button',{name:/excluded.*groceries/i}).focus();
  await expect(page.getByRole('tooltip')).toContainText('USD');
  await page.goto('/budget?tab=track&month=2026-05');
  await expect(page.getByText(/No budget activity was billed in INR/)).toBeVisible();
  await expect(page.locator('[data-slot="card-content"]').filter({hasText:'May 2026'})).toContainText('₹0*');
  await page.goto('/budget?tab=plan&month=2026-06');
  await expect(page.getByRole('status').filter({hasText:/3 transactions billed in USD/})).toBeVisible();
});
