import { test, expect } from '@playwright/test';

async function seedDamagedApp(context: import('@playwright/test').BrowserContext) {
  await context.addInitScript(() => {
    // Run only on the first navigation. The reset must survive a full reload.
    if (sessionStorage.getItem('g04-seeded')) return;
    sessionStorage.setItem('g04-seeded', '1');
    const now = new Date().toISOString();
    localStorage.setItem('budget-storage', JSON.stringify({ version: 0, state: {
      periods: { '2026-04': { month: '2026-04', income: 50000, allocations: [], hiddenCategories: [], createdAt: now, updatedAt: now } },
      notifications: { dismissedNoBudget: null, dismissedEOM: null },
    } }));
    localStorage.setItem('merchant-rule-storage', JSON.stringify({ version: 2, state: { rules: [
      { merchantKey: 'MARKET', categoryId: 'groceries', sourceType: 'bank', direction: 'debit', updatedAt: now },
    ] } }));
    localStorage.setItem('recurring-storage', JSON.stringify({ version: 0, state: {
      recurringPayments: [], excludedMerchants: [{ normalizedName: 'market', excludedAt: now }], lastScanned: now,
    } }));
    sessionStorage.setItem('pendingTransactions', 'legacy rows');
    sessionStorage.setItem('pendingVerificationReport', 'legacy verification');
    localStorage.setItem('transaction-storage', 'NOT_VALID_JSON{{{');
    localStorage.setItem('credit-card-storage', JSON.stringify({ state: { statements: [{ id: 'statement' }] }, version: 0 }));
    localStorage.setItem('chat-storage', JSON.stringify({ state: { messages: [{ id: 'message', role: 'user', content: 'How much did I spend?', timestamp: now }] }, version: 0 }));
    localStorage.setItem('insights-storage', JSON.stringify({ state: { results: { all: { id: 'result' } } }, version: 0 }));
    localStorage.setItem('settings-storage', JSON.stringify({ state: { llmProvider: 'lmstudio', llmServerUrl: 'http://localhost:1234', llmModel: 'test-model' }, version: 1 }));
    localStorage.setItem('onboarding-storage', JSON.stringify({ state: { hasCompletedOnboarding: true }, version: 1 }));
    localStorage.setItem('confirmedRemoteLlmUrls', JSON.stringify(['http://example.invalid']));
    localStorage.setItem('unrelated-origin-key', 'keep');
    sessionStorage.setItem('review-session-v1', '{"pending":true}');
  });
}

test('damaged ledger offers a confirmed full reset and returns to onboarding', async ({ context, page }) => {
  await seedDamagedApp(context);
  await page.goto('/settings');

  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await expect(page.getByText('Saved transaction data could not be loaded')).toBeVisible();
  const reset = page.getByRole('button', { name: 'Delete all data and start again' });
  await expect(reset).toBeVisible();
  await expect(page.getByRole('button', { name: 'Clear All Data', exact: true })).toHaveCount(0);

  expect(await page.evaluate(() => ['transaction-storage', 'credit-card-storage', 'budget-storage',
    'merchant-rule-storage', 'insights-storage', 'chat-storage', 'settings-storage', 'confirmedRemoteLlmUrls',
    'recurring-storage', 'onboarding-storage'].filter(key => !localStorage.getItem(key)))).toEqual([]);
  page.once('dialog', dialog => dialog.dismiss());
  await reset.click();
  expect(await page.evaluate(() => localStorage.getItem('transaction-storage'))).toBe('NOT_VALID_JSON{{{');

  page.once('dialog', dialog => {
    expect(dialog.message()).toContain('credit card statements');
    expect(dialog.message()).toContain('connection settings');
    return dialog.accept();
  });
  await reset.click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('dialog').getByRole('heading', { name: 'Welcome to FinSight' })).toBeVisible();
  expect(await page.evaluate(() => ({
    app: [
      'transaction-storage', 'credit-card-storage', 'budget-storage', 'merchant-rule-storage',
      'insights-storage', 'chat-storage', 'settings-storage', 'confirmedRemoteLlmUrls',
    ].map(key => localStorage.getItem(key)),
    recurring: JSON.parse(localStorage.getItem('recurring-storage') ?? 'null')?.state?.recurringPayments,
    onboarded: JSON.parse(localStorage.getItem('onboarding-storage') ?? 'null')?.state?.hasCompletedOnboarding,
    excluded: JSON.parse(localStorage.getItem('recurring-storage') ?? 'null')?.state?.excludedMerchants,
    review: ['review-session-v1', 'pendingTransactions', 'pendingVerificationReport'].map(key => sessionStorage.getItem(key)),
    unrelated: localStorage.getItem('unrelated-origin-key'),
  }))).toEqual({ app: Array(8).fill(null), recurring: [], onboarded: false, excluded: [], review: [null, null, null], unrelated: 'keep' });
});

test('failed deletion does not claim success or reload', async ({ context, page }) => {
  await seedDamagedApp(context);
  await page.goto('/settings');
  await expect(page.getByText('Saved transaction data could not be loaded')).toBeVisible();
  await page.evaluate(() => {
    const removeItem = Storage.prototype.removeItem;
    Storage.prototype.removeItem = function (key) {
      if (this === localStorage && key === 'transaction-storage') {
        throw new DOMException('Test storage refusal', 'SecurityError');
      }
      removeItem.call(this, key);
    };
  });
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Delete all data and start again' }).click();
  await expect(page.getByText('Could not delete all app data. Some data may already have been removed. Close other FinSight tabs and try again.')).toBeVisible();
  await expect(page).toHaveURL(/\/settings$/);
  expect(await page.evaluate(() => localStorage.getItem('transaction-storage'))).toBe('NOT_VALID_JSON{{{');
});
