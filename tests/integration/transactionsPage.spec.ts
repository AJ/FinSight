import { test, expect, type Page, type BrowserContext } from '@playwright/test';
import { clearAllStorage } from '@tests/utils/storageHelpers';
import { setupTestContext, mockCategorizationAPI } from '@tests/e2e/helpers/e2eHelpers';

/**
 * Integration coverage for the Transactions page in isolation. Data is seeded straight into
 * the transaction-store's localStorage envelope; the LLM is mocked so no model is required.
 * Each flow carries a negative assertion.
 *
 * Row presence is asserted via a tbody-row locator scoped by text rather than getByText,
 * because a row can render its description in two spans (merchant + description) once a
 * merchant is set — getByText then goes ambiguous under strict mode.
 */

const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };

// A realistic mix spanning every filter axis: roles (expense/income/transfer), sources
// (bank/card), categories, an active anomaly, a dismissed anomaly, and a needs-review row.
function baseTransactions() {
  return [
    { id: 't1', date: '2024-01-10T00:00:00.000Z', description: 'Big Basket', amount: 2500, type: 'debit', transactionSubType: 'purchase', category: 'groceries', localCurrency: INR, sourceType: 'bank' },
    { id: 't2', date: '2024-01-05T00:00:00.000Z', description: 'Acme Salary', amount: 50000, type: 'credit', transactionSubType: 'income', category: 'income', localCurrency: INR, sourceType: 'bank' },
    { id: 't3', date: '2024-01-08T00:00:00.000Z', description: 'Transfer To Savings', amount: 1000, type: 'debit', transactionSubType: 'self_transfer', category: 'transfer', localCurrency: INR, sourceType: 'bank' },
    { id: 't4', date: '2024-01-15T00:00:00.000Z', description: 'Amazon Card Purchase', amount: 1299, type: 'debit', transactionSubType: 'purchase', category: 'shopping', localCurrency: INR, sourceType: 'credit_card', isAnomaly: true },
    { id: 't5', date: '2024-01-12T00:00:00.000Z', description: 'Starbucks Coffee', amount: 250, type: 'debit', transactionSubType: 'purchase', category: 'dining', localCurrency: INR, sourceType: 'bank', isAnomaly: true, anomalyDismissed: true },
    { id: 't6', date: '2024-01-20T00:00:00.000Z', description: 'Netflix Subscription', amount: 649, type: 'debit', transactionSubType: 'purchase', category: 'entertainment', localCurrency: INR, sourceType: 'bank', reviewReasons: ['low_confidence'] },
  ];
}

async function seedTransactions(context: BrowserContext, transactions: ReturnType<typeof baseTransactions>) {
  const payload = JSON.stringify({
    state: { transactions, selectedIds: [], isCategorizing: false, categorizeProgress: '' },
    version: 0,
  });
  await context.addInitScript((data: string) => {
    localStorage.setItem('transaction-storage', data);
  }, payload);
}

const SEARCH_PLACEHOLDER = 'Search descriptions...';
// shadcn Select triggers render as role=combobox in DOM order: category, type, source.
const categorySelect = (page: Page) => page.getByRole('combobox').nth(0);
const typeSelect = (page: Page) => page.getByRole('combobox').nth(1);
const sourceSelect = (page: Page) => page.getByRole('combobox').nth(2);

/** Open a shadcn Select and pick an option, waiting for the option to mount first so the
 *  Radix popover-open doesn't race the click. */
async function choose(page: Page, trigger: ReturnType<typeof typeSelect>, option: string) {
  await trigger.click();
  const opt = page.getByRole('option', { name: option, exact: true });
  await expect(opt).toBeVisible({ timeout: 3000 });
  await opt.click();
}

/** A transaction row containing the given description text. */
const row = (page: Page, text: string) => page.locator('tbody tr').filter({ hasText: text });

/** Wait until the store has hydrated and a seeded row is on screen, so inputs are stable. */
async function waitForReady(page: Page, text: string) {
  await expect(row(page, text)).toBeVisible({ timeout: 10000 });
}

test.describe('Transactions page', () => {
  test.beforeEach(async ({ context }) => {
    await clearAllStorage(context);
    await setupTestContext(context);
    await mockCategorizationAPI(context);
  });

  test('renders seeded rows and the Showing footer', async ({ page, context }) => {
    await seedTransactions(context, baseTransactions());
    await page.goto('/transactions');

    await expect(row(page, 'Big Basket')).toBeVisible();
    await expect(row(page, 'Netflix Subscription')).toBeVisible();
    await expect(page.getByText(/Showing 6 of 6/)).toBeVisible();
  });

  test('saved duplicate links to its match and preserves other warnings after acknowledgement', async ({ page }) => {
    const primary = { ...baseTransactions()[0], id: 'duplicate-primary', description: 'Roastery Purchase A',
      amount: 340, reviewReasons: ['fingerprint_collision', 'low_confidence'],
      isAnomaly: true, anomalyTypes: ['duplicate', 'high_amount'],
      anomalyDetails: { duplicateOf: 'duplicate-peer', amountDeviation: 4 } };
    const peer = { ...baseTransactions()[0], id: 'duplicate-peer', description: 'Roastery Purchase B', amount: 340 };
    const legacy = { ...baseTransactions()[0], id: 'import-only', description: 'Old import finding',
      reviewReasons: ['fingerprint_collision'] };
    const payload = JSON.stringify({ state: { transactions: [primary, peer, legacy], selectedIds: [] }, version: 0 });
    await page.goto('/transactions');
    await page.evaluate(data => localStorage.setItem('transaction-storage', data), payload);
    await page.reload();
    const flagged = row(page, 'Roastery Purchase A');
    await expect(flagged.getByRole('button', { name: 'Potential duplicate for Roastery Purchase A' })).toBeVisible();
    await expect(flagged.getByRole('button', { name: 'Review flags for Roastery Purchase A' })).toBeVisible();
    await expect(flagged.getByRole('button', { name: 'Anomaly flags for Roastery Purchase A' })).toBeVisible();
    await expect(row(page, 'Old import finding').getByRole('button', { name: /Potential duplicate|Review flags/ })).toHaveCount(0);
    await page.getByPlaceholder(SEARCH_PLACEHOLDER).fill('Roastery Purchase A');
    await expect(row(page, 'Roastery Purchase B')).toHaveCount(0);
    await flagged.getByRole('button', { name: 'Potential duplicate for Roastery Purchase A' }).click();
    const details = page.getByLabel('Potential duplicate details');
    await expect(details).not.toContainText('Import check');
    await expect(details).toContainText('Roastery Purchase B');
    await details.getByRole('button', { name: 'Show matching transaction' }).click();
    await expect(page.getByPlaceholder(SEARCH_PLACEHOLDER)).toHaveValue('');
    await expect(row(page, 'Roastery Purchase B')).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-transaction-id')))
      .toBe('duplicate-peer');
    const search = page.getByPlaceholder(SEARCH_PLACEHOLDER);
    await search.click();
    // Type real keystrokes so focus theft cannot be masked by a single fill.
    await page.keyboard.type('Roastery');
    await expect(search).toHaveValue('Roastery');
    await expect(search).toBeFocused();
    await flagged.getByRole('button', { name: 'Potential duplicate for Roastery Purchase A' }).click();
    await details.getByRole('button', { name: 'Show matching transaction' }).click();
    await expect(details).toBeHidden();
    await expect(row(page, 'Roastery Purchase B')).toBeFocused();
    await expect(search).toHaveValue('Roastery');
    await flagged.getByRole('button', { name: 'Potential duplicate for Roastery Purchase A' }).click();
    await details.getByRole('button', { name: "I've checked this" }).click();
    const saved = await page.evaluate(() => {
      const state = JSON.parse(localStorage.getItem('transaction-storage')!).state;
      return state.transactions.find((transaction: { id: string }) => transaction.id === 'duplicate-primary');
    });
    expect(saved.reviewReasons).toEqual(['low_confidence']);
    expect(saved.dismissedReviewReasons ?? []).not.toContain('fingerprint_collision');
    expect(saved.dismissedAnomalyTypes).toEqual(['duplicate']);
    expect(saved.anomalyDismissed).toBeFalsy();
    await page.reload();
    const reloaded = row(page, 'Roastery Purchase A');
    await expect(reloaded.getByRole('button', { name: 'Review flags for Roastery Purchase A' })).toBeVisible();
    await expect(reloaded.getByRole('button', { name: 'Anomaly flags for Roastery Purchase A' })).toBeVisible();
    await reloaded.getByRole('button', { name: 'Potential duplicate for Roastery Purchase A' }).click();
    await expect(page.getByLabel('Potential duplicate details')).toContainText('Dismissed');
    await page.getByLabel('Potential duplicate details').getByRole('button', { name: 'Restore' }).click();
    await expect(page.getByLabel('Potential duplicate details')).toContainText('Active');
  });

  test('search filters rows by description and hides non-matches', async ({ page, context }) => {
    await seedTransactions(context, baseTransactions());
    await page.goto('/transactions');
    await waitForReady(page, 'Big Basket');

    await page.getByPlaceholder(SEARCH_PLACEHOLDER).fill('amazon');

    await expect(row(page, 'Amazon Card Purchase')).toBeVisible();
    await expect(row(page, 'Big Basket')).toBeHidden();
  });

  test('type filter: Income shows only the salary row', async ({ page, context }) => {
    await seedTransactions(context, baseTransactions());
    await page.goto('/transactions');
    await waitForReady(page, 'Big Basket');

    await choose(page, typeSelect(page), 'Income');

    await expect(row(page, 'Acme Salary')).toBeVisible();
    await expect(row(page, 'Big Basket')).toBeHidden();
  });

  test('source filter: Credit Card shows only the card row', async ({ page, context }) => {
    await seedTransactions(context, baseTransactions());
    await page.goto('/transactions');
    await waitForReady(page, 'Big Basket');

    await choose(page, sourceSelect(page), 'Credit Card');

    await expect(row(page, 'Amazon Card Purchase')).toBeVisible();
    await expect(row(page, 'Big Basket')).toBeHidden();
  });

  test('category filter sorts names alphabetically with Other last and selects only visible rows', async ({ page, context }) => {
    await seedTransactions(context, baseTransactions());
    await page.goto('/transactions');
    await waitForReady(page, 'Big Basket');
    await categorySelect(page).click();
    const options = page.getByRole('option');
    await expect(options.last()).toHaveText('Other');
    const names = (await options.allTextContents()).slice(1, -1);
    expect(names).toContain('Groceries');
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    await page.getByRole('option', { name: 'Groceries', exact: true }).click();
    await page.getByRole('checkbox', { name: 'Select all' }).click();
    await expect(page.getByText('1 selected', { exact: true })).toBeVisible();
    await expect(page.getByRole('checkbox', { name: 'Select Big Basket' })).toBeChecked();
  });

  test('category filter narrows to one category', async ({ page, context }) => {
    await seedTransactions(context, baseTransactions());
    await page.goto('/transactions');
    await waitForReady(page, 'Big Basket');

    await choose(page, categorySelect(page), 'Groceries');

    await expect(row(page, 'Big Basket')).toBeVisible();
    await expect(row(page, 'Acme Salary')).toBeHidden();
  });

  test('anomaly toggle shows only active anomalies; a dismissed one stays hidden', async ({ page, context }) => {
    await seedTransactions(context, baseTransactions());
    await page.goto('/transactions');
    await waitForReady(page, 'Big Basket');

    await page.getByRole('button', { name: /Anomalies/ }).click();

    await expect(row(page, 'Amazon Card Purchase')).toBeVisible();
    await expect(row(page, 'Starbucks Coffee')).toBeHidden(); // dismissed anomaly
    await expect(row(page, 'Big Basket')).toBeHidden(); // not an anomaly
  });

  test('dismissing the last active anomaly auto-clears the filter', async ({ page, context }) => {
    // Seed only the one active anomaly so dismissing it drives the count to zero.
    await seedTransactions(context, [baseTransactions()[3], baseTransactions()[0]]);
    await page.goto('/transactions');
    await waitForReady(page, 'Big Basket');

    await page.getByRole('button', { name: /Anomalies/ }).click();
    await expect(row(page, 'Big Basket')).toBeHidden();

    await page.getByRole('button', { name: 'Anomaly flags for Amazon Card Purchase', exact: true }).click();
    await page.getByRole('button', { name: 'Dismiss', exact: true }).click();

    // Filter auto-cleared: the non-anomaly row reappears.
    await expect(row(page, 'Big Basket')).toBeVisible();
  });

  test('needs-review toggle shows only rows carrying review reasons', async ({ page, context }) => {
    await seedTransactions(context, baseTransactions());
    await page.goto('/transactions');
    await waitForReady(page, 'Big Basket');

    await page.getByRole('button', { name: /Needs Review/ }).click();

    await expect(row(page, 'Netflix Subscription')).toBeVisible();
    await expect(row(page, 'Big Basket')).toBeHidden();
  });

  test('selection: row checkbox updates the count; select-all then Clear deselects', async ({ page, context }) => {
    await seedTransactions(context, baseTransactions());
    await page.goto('/transactions');
    await waitForReady(page, 'Big Basket');

    await page.getByRole('checkbox', { name: 'Select Big Basket' }).click();
    await expect(page.getByText(/1 selected/)).toBeVisible();

    await page.getByRole('checkbox', { name: 'Select all' }).click();
    await expect(page.getByText(/6 selected/)).toBeVisible();

    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(page.getByText(/selected/)).toHaveCount(0);
  });

  test('saved editor category change persists across reload', async ({ page }) => {
    // Seed via in-page localStorage (not addInitScript, which would re-run on reload and
    // clobber the change). Load once empty, set storage, then reload to hydrate.
    await page.goto('/transactions');
    await page.evaluate((txns) => {
      localStorage.setItem('transaction-storage', JSON.stringify({
        state: { transactions: txns, selectedIds: [], isCategorizing: false, categorizeProgress: '' },
        version: 0,
      }));
    }, baseTransactions());
    await page.reload();
    await waitForReady(page, 'Big Basket');

    await page.getByRole('button', { name: 'Edit Big Basket', exact: true }).click();
    await page.locator('#edit-category').selectOption('transportation');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Transaction updated', { exact: true })).toBeVisible();

    await page.reload();

    await expect(row(page, 'Big Basket').getByText('Transportation', { exact: true })).toBeVisible();
    await expect(row(page, 'Big Basket').getByText('Groceries', { exact: true })).toHaveCount(0);
  });

  test('Clear-filters resets an active search and then hides itself', async ({ page, context }) => {
    await seedTransactions(context, baseTransactions());
    await page.goto('/transactions');
    await waitForReady(page, 'Big Basket');

    await page.getByPlaceholder(SEARCH_PLACEHOLDER).fill('amazon');
    await expect(row(page, 'Big Basket')).toBeHidden();

    await page.getByRole('button', { name: 'Clear', exact: true }).click();

    // Search cleared → all rows back.
    await expect(row(page, 'Big Basket')).toBeVisible();
    await expect(row(page, 'Amazon Card Purchase')).toBeVisible();
  });

  test('?anomaly=true deep-link activates the anomaly filter on load', async ({ page, context }) => {
    await seedTransactions(context, baseTransactions());
    await page.goto('/transactions?anomaly=true');

    await expect(row(page, 'Amazon Card Purchase')).toBeVisible();
    await expect(row(page, 'Big Basket')).toBeHidden();
  });

  test('empty state copy differs by filter state', async ({ page, context }) => {
    await seedTransactions(context, []);
    await page.goto('/transactions');

    await expect(page.getByText('No transactions yet')).toBeVisible();

    await page.getByPlaceholder(SEARCH_PLACEHOLDER).fill('nothing');
    await expect(page.getByText('No transactions match your filters')).toBeVisible();
  });

  test('Reprocess All recategorizes and clears selection (mocked LLM)', async ({ page, context }) => {
    await seedTransactions(context, baseTransactions());
    await page.goto('/transactions');
    await waitForReady(page, 'Big Basket');

    await page.getByRole('checkbox', { name: 'Select Big Basket' }).click();
    await expect(page.getByText(/1 selected/)).toBeVisible();

    await page.getByRole('button', { name: /Reprocess All/ }).click();

    await expect(page.getByText('Categorization complete')).toBeVisible({ timeout: 20000 });
    // Selection is cleared in the recategorize finally block.
    await expect(page.getByText(/selected/)).toHaveCount(0);
    // All six rows remain after recategorization.
    await expect(page.locator('tbody tr')).toHaveCount(6);
  });

  test('Reprocess separates protected rows, absent answers, unresolved purposes and accepted changes', async ({ page, context }) => {
    const sent: string[] = [];
    await context.route('**/v1/chat/completions', async route => {
      const prompt = route.request().postDataJSON().messages[1].content as string;
      sent.push(...Array.from(prompt.matchAll(/"id":"([^"]+)"/g), m => m[1]));
      const purchase = { classificationStatus: 'resolved', transactionSubType: 'purchase', category: 'dining', confidence: 0.95 };
      await route.fulfill({ json: { choices: [{ message: { content: JSON.stringify({
        manual: purchase, confirmed: purchase, unknown: { classificationStatus: 'unresolved', reason: 'Purpose unclear' },
      }) }, finish_reason: 'stop' }] } });
    });
    const rows = ['investment', 'manual', 'missing', 'unknown', 'confirmed'].map((id, i) => ({
      id, date: '2024-01-10T00:00:00.000Z', description: 'Example purchase ' + i, amount: 100 + i,
      type: 'debit', localCurrency: INR, sourceType: 'bank',
      category: id === 'investment' ? 'investment' : 'groceries',
      transactionSubType: id === 'investment' ? 'investment' : 'purchase',
      categorizedBy: id === 'investment' ? 'rule' : id === 'manual' ? 'manual' : 'ai',
      reviewReasons: [], categoryConfidence: 0.95,
    }));
    await seedTransactions(context, rows);
    await page.goto('/transactions');
    await waitForReady(page, 'Example purchase 0');
    await page.getByRole('button', { name: 'Reprocess All' }).click();
    await expect(page.getByText('1 categorized. 1 needs review. 2 skipped. 1 could not be classified. Their existing categories were kept.', {exact:true})).toBeVisible();
    expect(sent.sort()).toEqual(['confirmed','manual','missing','unknown']);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('transaction-storage')!).state.transactions);
    expect(saved).toEqual(expect.arrayContaining([
      expect.objectContaining({ id:'investment', category:'investment', categorizedBy:'rule' }),
      expect.objectContaining({ id:'manual', category:'groceries', categorizedBy:'manual' }),
      expect.objectContaining({ id:'missing', category:'groceries', categorizedBy:'ai' }),
      expect.objectContaining({ id:'unknown', reviewReasons:expect.arrayContaining(['classification_unresolved']) }),
      expect.objectContaining({ id:'confirmed', category:'dining', categorizedBy:'ai' }),
    ]));
  });

  test('07C delayed reprocessing preserves a manual category and saves the eligible sibling subtype', async ({ page, context }) => {
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const requested = new Promise<void>(resolve => { started = resolve; });
    let requests = 0;
    await context.route('**/v1/chat/completions', async route => {
      requests++;
      started();
      await held;
      await route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ choices: [{ message: { content: JSON.stringify({
          'race-edited': { classificationStatus: 'resolved', transactionSubType: 'purchase', category: 'shopping', confidence: 0.96 },
          'race-sibling': { classificationStatus: 'resolved', transactionSubType: 'charge', category: 'taxes', confidence: 0.95 },
        }) }, finish_reason: 'stop' }] }),
      });
    });

    await page.goto('/transactions');
    await page.evaluate(currency => {
      localStorage.setItem('transaction-storage', JSON.stringify({ version: 4, state: {
        transactions: ['race-edited', 'race-sibling'].map((id, index) => ({
          id, date: '2024-01-15T00:00:00.000Z',
          description: index === 0 ? 'Corner Cafe purchase' : 'Account tax charge',
          amount: 100 + index, type: 'debit', transactionSubType: 'purchase',
          category: 'other', categoryConfidence: 0.8, categorizedBy: 'ai',
          sourceType: 'bank', localCurrency: currency, reviewReasons: [],
        })), selectedIds: [], bankSummaries: [], isCategorizing: false, categorizeProgress: '',
      } }));
    }, INR);
    await page.reload();
    await waitForReady(page, 'Corner Cafe purchase');

    try {
      await page.getByRole('button', { name: 'Reprocess All', exact: true }).click();
      await requested;
      await page.getByRole('button', { name: 'Edit Corner Cafe purchase', exact: true }).click();
      await page.locator('#edit-category').selectOption('dining');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(page.getByText('Transaction updated', { exact: true })).toBeVisible();
      release();
      await expect(page.getByText('Categorization complete', { exact: true })).toBeVisible();
      await expect(row(page, 'Corner Cafe purchase').getByText('Dining', { exact: true })).toBeVisible();
      await expect(row(page, 'Account tax charge').getByText('Taxes', { exact: true })).toBeVisible();
      expect(requests).toBe(1);
      const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('transaction-storage')!).state.transactions);
      expect(saved).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'race-edited', category: 'dining', transactionSubType: 'purchase', categorizedBy: 'manual' }),
        expect.objectContaining({ id: 'race-sibling', category: 'taxes', transactionSubType: 'charge', categorizedBy: 'ai' }),
      ]));
      await expect(page.getByText('1 categorized. 0 need review. 1 skipped.', { exact: true })).toBeVisible();
      await page.reload();
      await waitForReady(page, 'Corner Cafe purchase');
      await expect(row(page, 'Corner Cafe purchase').getByText('Dining', { exact: true })).toBeVisible();
      await expect(row(page, 'Account tax charge').getByText('Taxes', { exact: true })).toBeVisible();
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('transaction-storage')!).state.transactions)).toEqual(saved);
    } finally {
      release();
    }
  });
});
