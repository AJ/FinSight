import { test, expect } from '@playwright/test';
import { setupTestContext, mockCategorizationAPI } from '../e2e/helpers/e2eHelpers';
import { bankRow, cardRow, cardStatement, seedLedger, seedReview } from './helpers/uiFixtures';

test.describe('Settings change propagation E2E', () => {
  test.beforeEach(async ({ context }) => {
    await setupTestContext(context);
    await mockCategorizationAPI(context);
  });

  test('clear all data when stores are already empty still shows confirm dialog', async ({ page }) => {
    await page.goto('/settings');

    const clearBtn = page.getByRole('button', { name: /clear.*data|reset.*all/i });
    await expect(clearBtn).toBeVisible({ timeout: 5000 });

    // Confirm dialog must appear even with empty stores, followed by success alert
    let dialogCount = 0;
    page.on('dialog', async (dialog) => {
      dialogCount++;
      if (dialogCount === 1) {
        expect(dialog.type()).toBe('confirm');
        expect(dialog.message()).toContain('This cannot be undone.');
      } else {
        expect(dialog.type()).toBe('alert');
        expect(dialog.message()).toContain('cleared successfully');
      }
      await dialog.accept();
    });
    await clearBtn.click();

    expect(dialogCount).toBe(2);
    // Page should not crash — settings page still rendered
    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  });

  test('clear all data removes saved statements and the pending review', async ({ context, page }) => {
    await seedLedger(context, [cardRow()], [cardStatement]);
    await seedReview(context, [bankRow({ description: 'Pending statement purchase' })]);
    await page.goto('/review');
    await expect(page.getByText('Pending statement purchase', { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText('Pending statement purchase', { exact: true })).toBeVisible();
    await page.goto('/settings');
    const currency = page.getByRole('combobox', { name: 'Currency', exact: true });
    await expect(currency).toBeDisabled();
    await page.evaluate(() => {
      sessionStorage.setItem('pendingTransactions', 'legacy transactions');
      sessionStorage.setItem('pendingVerificationReport', 'legacy verification');
    });

    const dialogs: string[] = [];
    page.on('dialog', async dialog => {
      dialogs.push(dialog.message());
      await dialog.accept();
    });
    await page.getByRole('button', { name: 'Clear All Data', exact: true }).click();
    expect(dialogs).toHaveLength(2);
    expect(dialogs[0]).toContain('pending statement reviews');
    expect(dialogs[1]).toBe('All data cleared successfully!');
    await expect(currency).toBeEnabled();
    expect(await page.evaluate(() => ({
      pending: ['review-session-v1', 'pendingTransactions', 'pendingVerificationReport'].map(key => sessionStorage.getItem(key)),
      transactions: JSON.parse(localStorage.getItem('transaction-storage')!).state.transactions,
      statements: JSON.parse(localStorage.getItem('credit-card-storage')!).state.statements,
      model: JSON.parse(localStorage.getItem('settings-storage')!).state.llmModel,
      onboarded: JSON.parse(localStorage.getItem('onboarding-storage')!).state.hasCompletedOnboarding,
    }))).toEqual({ pending: [null, null, null], transactions: [], statements: [], model: 'test-model', onboarded: true });
    await page.goto('/review');
    await expect(page).toHaveURL(new URL('/', page.url()).href);
  });

  test('clear all data reports storage cleanup failure', async ({ context, page }) => {
    await seedLedger(context, [cardRow()], [cardStatement]);
    await seedReview(context, [bankRow()]);
    await page.goto('/settings');
    await page.evaluate(() => {
      const removeItem = Storage.prototype.removeItem;
      Storage.prototype.removeItem = function (key) {
        if (this === sessionStorage && key === 'review-session-v1') throw new DOMException('Test storage refusal', 'SecurityError');
        removeItem.call(this, key);
      };
    });
    const alerts: string[] = [];
    page.on('dialog', async dialog => {
      if (dialog.type() === 'alert') alerts.push(dialog.message());
      await dialog.accept();
    });
    await page.getByRole('button', { name: 'Clear All Data', exact: true }).click();
    expect(alerts).toEqual(['Could not clear all data. Some data may remain. Try again.']);
    expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).not.toBeNull();
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('transaction-storage')!).state.transactions)).toHaveLength(1);
  });

});

test.describe('Base currency lock with imported transactions', () => {
  test.beforeEach(async ({ context }) => {
    await setupTestContext(context);
    await mockCategorizationAPI(context);

    await seedLedger(context, [bankRow({ description: 'Currency Test Transaction', amount: 1500 })]);
  });

  async function expectCurrencyLocked(page: import('@playwright/test').Page): Promise<void> {
    await page.goto('/settings');
    await expect(page.locator('#currency')).toBeDisabled();
    await expect(page.getByText('Base currency cannot be changed while imported statements or a pending review exist.')).toBeVisible();
  }

  test('dashboard keeps its recorded currency when base currency is locked', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByText(/₹1,500(?:\.00)?/).first()).toBeVisible({ timeout: 10000 });
    await expectCurrencyLocked(page);
    await page.goto('/');
    await expect(page.getByText(/₹1,500(?:\.00)?/).first()).toBeVisible({ timeout: 10000 });
  });

  test('transaction list keeps its recorded currency when base currency is locked', async ({ page }) => {
    await page.goto('/transactions');
    await expect(page.getByRole('row').filter({ hasText: 'Currency Test Transaction' }).getByText(/₹1,500(?:\.00)?/)).toBeVisible({ timeout: 10000 });
    await expectCurrencyLocked(page);
    await page.goto('/transactions');
    await expect(page.getByRole('row').filter({ hasText: 'Currency Test Transaction' }).getByText(/₹1,500(?:\.00)?/)).toBeVisible({ timeout: 10000 });
  });
});

test('saved budgets block a currency change until explicitly cleared', async ({ page, context }) => {
  await setupTestContext(context);
  await mockCategorizationAPI(context);
  await context.addInitScript(() => {
    if (sessionStorage.getItem('budget-seeded')) return;
    sessionStorage.setItem('budget-seeded', 'yes');
    localStorage.setItem('budget-storage', JSON.stringify({
      state: {
        periods: {
          '2026-04': { month: '2026-04', income: 1000, allocations: [], hiddenCategories: [], createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-01T00:00:00Z' },
        },
        notifications: { dismissedNoBudget: null, dismissedEOM: null },
      },
      version: 0,
    }));
    localStorage.setItem('chat-storage', JSON.stringify({ state: { messages: [{ id: 'keep', role: 'user', content: 'Keep me', timestamp: '2026-04-01T00:00:00Z' }] }, version: 0 }));
  });
  await page.goto('/settings');
  await expect(page.locator('#currency')).toBeDisabled();
  await expect(page.getByText('Base currency cannot be changed while saved budgets exist.', { exact: false })).toBeVisible();

  page.once('dialog', dialog => {
    expect(dialog.message()).toContain('Clear the saved budget for April 2026?');
    return dialog.dismiss();
  });
  await page.getByRole('button', { name: 'Clear saved budgets' }).click();
  await expect(page.locator('#currency')).toBeDisabled();
  expect(await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('budget-storage')!).state.periods))).toEqual(['2026-04']);

  const messages: string[] = [];
  page.on('dialog', dialog => { messages.push(dialog.message()); return dialog.accept(); });
  await page.getByRole('button', { name: 'Clear saved budgets' }).click();
  expect(messages).toEqual([expect.stringContaining('April 2026'), 'Saved budgets cleared. You can now change the base currency.']);
  await expect(page.locator('#currency')).toBeEnabled();
  await page.locator('#currency').click();
  await page.getByRole('option', { name: /US Dollar/ }).first().click();
  await page.reload();
  await expect(page.locator('#currency')).toContainText('US Dollar');
  expect(await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('budget-storage')!).state.periods))).toEqual([]);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('chat-storage')!).state.messages[0].content)).toBe('Keep me');
});

test.describe('Settings persistence', () => {
  test.beforeEach(async ({ context }) => {
    await setupTestContext(context);
    await mockCategorizationAPI(context);
  });

  for (const clear of [false, true]) {
    test(`${clear ? 'confirming removes' : 'cancelling keeps'} transactions and chat after reload`, async ({ page, context }) => {
      await seedLedger(context, [bankRow({ description: 'Preserved Txn' })]);
      await page.goto('/settings');
      await page.evaluate(() => localStorage.setItem('chat-storage', JSON.stringify({
        state: { messages: [{ id: 'm1', role: 'user', content: 'Monthly expenses?', timestamp: new Date().toISOString() }],
          selectedModel: 'test-model' }, version: 0,
      })));
      await page.reload();
      const saved = () => page.evaluate(() => ({
        rows: JSON.parse(localStorage.getItem('transaction-storage')!).state.transactions.length,
        messages: JSON.parse(localStorage.getItem('chat-storage')!).state.messages.length,
      }));
      await expect(page.getByText(/1 transactions? in storage/)).toBeVisible();
      expect(await saved()).toEqual({ rows: 1, messages: 1 });
      const dialogs: string[] = [];
      page.on('dialog', dialog => {
        dialogs.push(dialog.type());
        if (dialog.type() === 'confirm') expect(dialog.message()).toContain('This cannot be undone.');
        else expect(dialog.message()).toBe('All data cleared successfully!');
        return clear ? dialog.accept() : dialog.dismiss();
      });
      await page.getByRole('button', { name: 'Clear All Data', exact: true }).click();
      expect(dialogs).toEqual(clear ? ['confirm', 'alert'] : ['confirm']);
      await page.goto('/transactions');
      await expect(page.getByText(clear ? 'No transactions yet' : 'Preserved Txn').first()).toBeVisible();
      expect(await saved()).toEqual(clear ? { rows: 0, messages: 0 } : { rows: 1, messages: 1 });
    });
  }

  test('a refused ledger clear restores the saved count and keeps currency locked', async ({ context, page }) => {
    await seedLedger(context, [bankRow()]);
    await page.goto('/settings');
    const dialogs: string[] = [];
    page.on('dialog', d => { dialogs.push(d.message()); return d.accept(); });
    await rejectWrite(page, 'transaction-storage');
    await page.getByRole('button', { name: 'Clear All Data', exact: true }).click();
    expect(dialogs).toEqual([expect.stringContaining('Clear ALL data?'), expect.stringContaining('Could not clear all data')]);
    await expect(page.getByText(/1 transactions? in storage/)).toBeVisible();
    await expect(page.locator('#currency')).toBeDisabled();
    await page.goto('/transactions');
    await expect(page.getByText('Market purchase').first()).toBeVisible();
  });

  test('currency save failure shows an error and restores the previous selection before reload', async ({ page }) => {
    await page.goto('/settings');
    await expect(page.locator('#currency')).toContainText('Indian Rupee');
    await rejectWrite(page, 'settings-storage');
    await page.locator('#currency').click();
    await page.getByRole('option', { name: /US Dollar/ }).first().click();
    await expect(page.getByRole('alert').filter({ hasText: 'new base currency' }))
      .toHaveText('Couldn’t save the new base currency. Your previous currency is still in use.');
    await expect(page.locator('#currency')).toContainText('Indian Rupee');
    await page.reload();
    await expect(page.locator('#currency')).toContainText('Indian Rupee');
  });

  test('budget confirmation counts saved months even if Settings loaded before the second save', async ({ page, context }) => {
    await page.goto('/settings');
    const writer = await context.newPage();
    await writer.goto('/settings');
    const save = async (months: string[]) => writer.evaluate(months => {
      const now = new Date().toISOString();
      const periods = Object.fromEntries(months.map(month => [month, { month, income: 10000,
        allocations: [], hiddenCategories: [], createdAt: now, updatedAt: now }]));
      localStorage.setItem('budget-storage', JSON.stringify({ version: 0, state: { periods,
        notifications: { dismissedNoBudget: null, dismissedEOM: null } } }));
    }, months);
    await save(['2026-04']);
    await page.reload();
    const button = page.getByRole('button', { name: 'Clear saved budgets' });
    await expect(button).toBeVisible();
    await save(['2026-04', '2026-05']);
    await page.bringToFront();
    await rejectWrite(page, 'budget-storage');
    const messages: string[] = [];
    page.on('dialog', d => { messages.push(d.message()); return d.accept(); });
    await button.click();
    expect(messages).toEqual([expect.stringContaining('Clear all 2 saved monthly budgets?'), expect.stringContaining('Could not clear saved budgets')]);
    await page.reload();
    await expect(page.locator('#currency')).toBeDisabled();
    expect(await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('budget-storage')!).state.periods))).toEqual(['2026-04', '2026-05']);
  });
});

async function rejectWrite(page: import('@playwright/test').Page, key: string) {
  await page.evaluate(key => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (this === localStorage && name === key) throw new DOMException('Write refused', 'QuotaExceededError');
      write.call(this, name, value);
    };
  }, key);
}
