import { test, expect, type BrowserContext } from '@playwright/test';
import { bankRow, seedLedger } from './helpers/uiFixtures';
import { getTransactionsFromStorage, clearAllStorage } from '@tests/utils/storageHelpers';
import { getCategoryById } from '@/lib/categorization/categories';
import { skipIfNoLiveLLM, seedLiveLLMSettings } from '@tests/e2e/helpers/liveTestHelpers';

/**
 * Live-LLM e2e: "Reprocess All" runs the real categorization service against a running
 * Ollama/LM Studio model. Skipped unless LIVE_LLM_URL is set. Complements the mocked-LLM
 * Reprocess coverage in tests/integration/transactionsPage.spec.ts (which checks the wiring);
 * this one checks that real categories actually come back and land on the rows.
 */

const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };

// Merchants with an obvious keyword/category signal so a real model has something to classify.
const LIVE_TXNS = [
  { id: 's1', date: '2024-01-10T00:00:00.000Z', description: 'SWIGGY FOOD ORDER', amount: 350, type: 'debit', category: 'other', localCurrency: INR, sourceType: 'bank' },
  { id: 's2', date: '2024-01-11T00:00:00.000Z', description: 'AMAZON PURCHASE', amount: 1299, type: 'debit', category: 'other', localCurrency: INR, sourceType: 'bank' },
  { id: 's3', date: '2024-01-12T00:00:00.000Z', description: 'NETFLIX SUBSCRIPTION', amount: 649, type: 'debit', category: 'other', localCurrency: INR, sourceType: 'bank' },
];

async function seedUncategorized(context: BrowserContext) {
  const payload = JSON.stringify({
    state: { transactions: LIVE_TXNS, selectedIds: [], isCategorizing: false, categorizeProgress: '' },
    version: 0,
  });
  await context.addInitScript((data: string) => {
    localStorage.setItem('transaction-storage', data);
  }, payload);
}

test.describe('Transactions Reprocess — Live LLM', () => {
  test.beforeEach(async ({ context }) => {
    skipIfNoLiveLLM();
    await clearAllStorage(context);
    await seedLiveLLMSettings(context);
  });

  test('legacy purchases without a subtype need review and skip generation', async ({ page, context }) => {
    const requests: string[] = [];
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/v1/chat/completions')) requests.push(request.url());
    });
    await seedUncategorized(context);
    await page.goto('/transactions');
    await expect(page.locator('tbody tr')).toHaveCount(3);
    await page.getByRole('button', { name: 'Reprocess All' }).click();
    await expect(page.getByText(/0 categorized\. 0 need review\. 3 skipped/)).toBeVisible();
    expect(requests).toEqual([]);
    await expect(page.getByRole('button', { name: /^Review flags for/ })).toHaveCount(3);
    expect((await getTransactionsFromStorage(page)).map(row => row.category)).toEqual(['other', 'other', 'other']);
  });

  test('Reprocess All saves model classifications without changing charges', async ({ page, context }) => {
    test.setTimeout(180000);
    const rows = LIVE_TXNS.map(({ id, description, amount, date }) =>
      bankRow({ id, description, amount, date, merchant: description, category: 'other', transactionSubType: 'purchase' }));
    await seedLedger(context, rows);
    await page.goto('/transactions');
    await expect(page.locator('tbody tr').getByText('Other', { exact: true })).toHaveCount(3);
    const reply = page.waitForResponse(r => r.request().method() === 'POST' &&
      r.url().endsWith('/v1/chat/completions'), { timeout: 150000 });
    await page.getByRole('button', { name: 'Reprocess All' }).click();
    expect((await reply).status()).toBe(200);
    await expect(page.getByText('Categorization complete')).toBeVisible({ timeout: 150000 });
    const saved = await getTransactionsFromStorage(page);
    expect(saved).toHaveLength(rows.length);
    const changed = saved.filter(row => row.categorizedBy === 'ai' && row.category !== 'other');
    expect(changed.length).toBeGreaterThan(0);
    await page.reload();
    for (const row of rows) {
      expect(saved.find(t => t.id === row.id)).toMatchObject({ amount: row.amount, description: row.description, type: row.type });
    }
    for (const row of changed) {
      const category = getCategoryById(String(row.category));
      if (!category) throw new Error('Unknown model category');
      await expect(page.locator('tbody tr').filter({ hasText: String(row.description) })
        .getByText(category.name, { exact: true })).toBeVisible();
    }
    expect(await getTransactionsFromStorage(page)).toEqual(saved);
  });
});
