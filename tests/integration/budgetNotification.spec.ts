import { test, expect } from '@playwright/test';
import { freezeBrowserDate, setupTestContext } from '@tests/e2e/helpers/e2eHelpers';

test.describe('Budget Notification Banner', () => {
  test('updates the reminder and action month while the dashboard stays mounted', async ({ page, context }) => {
    const octoberEnd = await page.evaluate(() => new Date(2026, 9, 31, 23, 59).getTime());
    await page.clock.install({ time: new Date(octoberEnd) });
    await setupTestContext(context);
    await context.addInitScript(() => {
      localStorage.setItem('budget-storage', JSON.stringify({
        state: {
          periods: {
            '2026-10': {
              month: '2026-10', income: 50000,
              allocations: [{ categoryId: 'groceries', amount: 15000 }],
              hiddenCategories: [], createdAt: '2026-10-01T00:00:00.000Z',
              updatedAt: '2026-10-01T00:00:00.000Z',
            },
          },
          notifications: { dismissedNoBudget: null, dismissedEOM: null },
        },
        version: 0,
      }));
      localStorage.setItem('transaction-storage', JSON.stringify({
        state: {
          transactions: [{
            id: 'october-purchase', date: '2026-10-15', description: 'Grocery purchase',
            amount: 100, type: 'debit', transactionSubType: 'purchase',
            category: 'groceries', sourceType: 'bank',
            localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
          }],
          bankSummaries: [],
        },
        version: 4,
      }));
    });

    await page.goto('/');
    await expect(page.getByText('New month starting soon. Set up your November 2026 budget.')).toBeVisible();

    await page.clock.fastForward(120000);
    await expect(page.getByText('No budget for November 2026.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Set one up' })).toBeVisible();

    const december = await page.evaluate(() => new Date(2026, 11, 3, 12).getTime());
    await page.clock.setFixedTime(new Date(december));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.getByText('No budget for December 2026.')).toBeVisible();
    await page.getByRole('button', { name: 'Set one up' }).click();
    await expect(page).toHaveURL(/\/budget\?tab=plan&month=2026-12/);
  });

  test('Plan now opens a draft; only Save creates the next-month budget', async ({ page, context }) => {
    await freezeBrowserDate(context, '2026-10-29T12:00:00.000Z');
    await setupTestContext(context);
    await context.addInitScript(() => {
      if (!localStorage.getItem('budget-storage')) {
        localStorage.setItem('budget-storage', JSON.stringify({
          state: {
            periods: {
              '2026-10': {
                month: '2026-10', income: 50000,
                allocations: [{ categoryId: 'groceries', amount: 15000 }],
                hiddenCategories: [], createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
              },
            },
            notifications: { dismissedNoBudget: null, dismissedEOM: null },
          },
          version: 0,
        }));
      }
      if (!localStorage.getItem('transaction-storage')) {
        localStorage.setItem('transaction-storage', JSON.stringify({
          state: {
            transactions: [{
              id: 'budget-reminder-purchase', date: '2026-10-15', description: 'Grocery purchase',
              amount: 100, type: 'debit', category: 'groceries', sourceType: 'bank',
              localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
            }],
            bankSummaries: [],
          },
          version: 0,
        }));
      }
    });

    const savedMonths = () => page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('budget-storage')!).state.periods));
    await page.goto('/');
    await expect(page.getByRole('button', { name: 'Plan now' })).toBeVisible();
    expect(await savedMonths()).toEqual(['2026-10']);
    await page.getByRole('button', { name: 'Plan now' }).click();
    await expect(page).toHaveURL(/\/budget\?tab=plan&month=2026-11/);
    await expect(page.getByLabel('Budget for Groceries')).toHaveValue('15000');
    await expect(page.getByLabel('Total Budget', { exact: true })).toHaveValue('');
    expect(await savedMonths()).toEqual(['2026-10']);

    await page.goto('/');
    expect(await savedMonths()).toEqual(['2026-10']);
    await expect(page.getByRole('button', { name: 'Plan now' })).toBeVisible();
    await page.getByRole('button', { name: 'Plan now' }).click();
    await page.getByLabel('Total Budget', { exact: true }).fill('50000');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(savedMonths).toEqual(['2026-10', '2026-11']);
  });

  test('no-budget banner on dashboard', async ({ page, context }) => {
    await freezeBrowserDate(context, '2026-04-15T12:00:00.000Z');
    await context.clearCookies();
    await context.addInitScript(() => {
      localStorage.clear();
      sessionStorage.clear();

      localStorage.setItem('onboarding-storage', JSON.stringify({
        state: { hasCompletedOnboarding: true },
        version: 1,
      }));
      localStorage.setItem('settings-storage', JSON.stringify({
        state: { llmProvider: 'lmstudio', llmServerUrl: 'http://localhost:1234', llmModel: 'test-model' },
        version: 1,
      }));
      localStorage.setItem('transaction-storage', JSON.stringify({
        state: {
          transactions: [{
            id: 'test-txn-001',
            date: '2026-04-15T12:00:00.000Z',
            description: 'Test grocery purchase',
            amount: 42.50,
            type: 'debit',
            category: 'groceries',
            localCurrency: { code: 'USD', symbol: '$', name: 'US Dollar' },
          }],
          selectedIds: [],
          isCategorizing: false,
          categorizeProgress: '',
        },
        version: 0,
      }));
    });

    await page.goto('/');
    await page.waitForLoadState('domcontentloaded');

    // Dashboard should show the data view (not WelcomeScreen)
    await expect(page.getByText(/\d+ transactions?/)).toBeVisible({ timeout: 10000 });

    // The no-budget notification text should be visible
    await expect(page.getByText(/no budget for/i)).toBeVisible({ timeout: 10000 });

    // Verify the "Set one up" action button is visible
    await expect(page.getByRole('button', { name: /set one up/i })).toBeVisible();
  });
});

test('a rejected dismissal keeps the reminder available and a successful retry survives reload', async ({page,context}) => {
  await freezeBrowserDate(context,'2026-04-15T12:00:00.000Z');
  await setupTestContext(context);
  await context.addInitScript(() => {
    localStorage.setItem('transaction-storage',JSON.stringify({version:4,state:{transactions:[{
      id:'purchase',date:'2026-04-10',description:'Market',amount:200,category:'groceries',
      type:'debit',transactionSubType:'purchase',sourceType:'bank',
      localCurrency:{code:'INR',symbol:'₹',name:'Indian Rupee'}
    }]}}));
  });
  await page.goto('/');
  const reminder = page.getByText('No budget for April 2026.');
  await expect(reminder).toBeVisible();
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key,value) {
      if (key === 'budget-storage') {
        Storage.prototype.setItem = original;
        throw new DOMException('Storage full','QuotaExceededError');
      }
      original.call(this,key,value);
    };
  });
  const dismiss = page.getByRole('button',{name:'Dismiss',exact:true});
  await dismiss.click();
  await expect(page.getByText(/dismiss the budget reminder/i)).toBeVisible();
  await expect(reminder).toBeVisible();
  await dismiss.click();
  await expect(reminder).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading',{name:'Dashboard',exact:true})).toBeVisible();
  await expect(reminder).toHaveCount(0);
});
