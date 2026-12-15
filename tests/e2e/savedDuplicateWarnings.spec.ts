import { test, expect } from '@playwright/test';
import { bankRow, seedLedger } from './helpers/uiFixtures';
import { getTransactionsFromStorage } from '../utils/storageHelpers';
import { setupTestContext } from './helpers/e2eHelpers';
import { Transaction } from '@/models/Transaction';
import { detectAnomalies } from '@/lib/anomaly/detector';
import '@/lib/categorization/categories';

test.beforeEach(async ({ context }) => { await setupTestContext(context); });

test('the duplicate panel excludes another billed currency and a one-paisa difference', async ({ page, context }) => {
  const rows = [
    bankRow({ id: 'first', description: 'CITY BOOKS A', amount: 10 }),
    bankRow({ id: 'usd', description: 'CITY BOOKS B', amount: 10,
      localCurrency: { code: 'USD', symbol: '$', name: 'US Dollar' } }),
    bankRow({ id: 'paisa', description: 'CITY BOOKS C', amount: 10.01 }),
    bankRow({ id: 'match', description: 'CITY BOOKS D', amount: 10 }),
  ];
  await seedLedger(context, detectAnomalies(rows.map(row => Transaction.fromJSON(row))).map(row => row.toJSON()));
  await page.goto('/transactions');
  await expect(page.getByRole('button', { name: /^Potential duplicate for CITY BOOKS/ })).toHaveCount(2);
  await page.getByRole('button', { name: 'Potential duplicate for CITY BOOKS A' }).click();
  const panel = page.getByRole('dialog', { name: 'Potential duplicate details' });
  await expect(panel.getByRole('listitem')).toHaveCount(1);
  await expect(panel.getByRole('listitem')).toContainText('CITY BOOKS D');
  await expect(panel.getByRole('button', { name: /more possible/ })).toHaveCount(0);
});

function duplicateRows() {
  return detectAnomalies([
    bankRow({ id: 'duplicate-a', description: 'REPEATED GROCERY MARKET A', amount: 1000 }),
    bankRow({ id: 'duplicate-b', description: 'REPEATED GROCERY MARKET B', amount: 1000 }),
  ].map(row => Transaction.fromJSON(row))).map(row => row.toJSON());
}

test('duplicate details show every matching saved row and open the chosen one', async ({ page, context }) => {
  const rows = detectAnomalies(['a', 'b', 'c', 'd'].map(id =>
    Transaction.fromJSON(bankRow({ id: `four-way-${id}`, description: 'SAV HOLDINGS GROUP, INC. 8885808790', amount: 848.45 }))))
    .map(row => row.toJSON());
  await seedLedger(context, rows);
  await page.goto('/transactions');
  await page.locator('tr[data-transaction-id="four-way-a"]')
    .getByRole('button', { name: /^Potential duplicate for/ }).click();
  const details = page.getByRole('dialog', { name: 'Potential duplicate details' });
  await expect(details.getByText('Possible match', { exact: true })).toBeVisible();
  const matches = details.getByRole('list', { name: 'Possible matching transactions' }).getByRole('listitem');
  await expect(matches).toHaveCount(1);
  const more = details.getByRole('button', { name: '2 more possible matches' });
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  await more.click();
  await expect(more).toHaveCount(0);
  await expect(details.getByRole('button', { name: 'Show fewer matches' })).toHaveAttribute('aria-expanded', 'true');
  await expect(matches).toHaveCount(3);
  await details.getByRole('button', { name: 'Show match 2' }).click();
  await expect(page.locator('tr[data-transaction-id="four-way-c"]')).toBeFocused();
});

test('saving a correction removes obsolete duplicate flags from both rows and survives reload', async ({ page, context }) => {
  await seedLedger(context, duplicateRows());
  await page.goto('/transactions');
  await expect(page.getByRole('button', { name: /^Potential duplicate for REPEATED GROCERY MARKET/ })).toHaveCount(2);
  await page.getByRole('button', { name: 'Edit REPEATED GROCERY MARKET A', exact: true }).click();
  await page.locator('#edit-amount').fill('1500');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Edit Transaction', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Potential duplicate for REPEATED GROCERY MARKET/ })).toHaveCount(0);
  const rows = await getTransactionsFromStorage(page);
  expect(rows.map(row => row.amount)).toEqual([1500, 1000]);
  for (const row of rows) {
    expect(row.isAnomaly).not.toBe(true);
    expect(row).not.toHaveProperty('anomalyDetails');
    expect(row).not.toHaveProperty('anomalyDismissed');
  }
  await page.reload();
  expect(await getTransactionsFromStorage(page)).toEqual(rows);
  await expect(page.getByRole('button', { name: /^Potential duplicate for REPEATED GROCERY MARKET/ })).toHaveCount(0);
});

test('category-only edits retain duplicate dismissal; changed evidence reactivates it', async ({ page, context }) => {
  await seedLedger(context, duplicateRows());
  await page.goto('/transactions');
  await page.getByRole('button', { name: 'Potential duplicate for REPEATED GROCERY MARKET A', exact: true }).click();
  await page.getByRole('dialog', { name: 'Potential duplicate details', exact: true }).getByRole('button', { name: "I've checked this", exact: true }).click();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Edit REPEATED GROCERY MARKET A', exact: true }).click();
  await page.locator('#edit-category').selectOption('shopping');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  let rows = await getTransactionsFromStorage(page);
  expect(rows[0]).toMatchObject({ category: 'shopping', anomalyDismissed: false, dismissedAnomalyTypes: ['duplicate'], anomalyTypes: ['duplicate'] });
  await page.getByRole('button', { name: 'Potential duplicate for REPEATED GROCERY MARKET A', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Potential duplicate details', exact: true }).getByRole('button', { name: 'Restore', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Edit REPEATED GROCERY MARKET A', exact: true }).click();
  await page.locator('#edit-desc').fill('REPEATED.GROCERY MARKET A');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  rows = await getTransactionsFromStorage(page);
  for (const row of rows) {
    expect(row).toMatchObject({ isAnomaly: true, anomalyDismissed: false, anomalyTypes: ['duplicate'] });
    expect(row).not.toHaveProperty('dismissedAnomalyTypes');
  }
  await page.reload();
  expect(await getTransactionsFromStorage(page)).toEqual(rows);
  await page.getByRole('button', { name: 'Potential duplicate for REPEATED.GROCERY MARKET A', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Potential duplicate details', exact: true }).getByRole('button', { name: "I've checked this", exact: true })).toBeVisible();
});

test('a failed correction keeps both duplicate flags and the unsaved draft', async ({ page, context }) => {
  await seedLedger(context, duplicateRows());
  await page.goto('/transactions');
  const before = await getTransactionsFromStorage(page);
  await page.getByRole('button', { name: 'Edit REPEATED GROCERY MARKET A', exact: true }).click();
  await page.locator('#edit-amount').fill('1500');
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key === 'transaction-storage') throw new DOMException('Synthetic quota boundary', 'QuotaExceededError');
      return original.call(this, key, value);
    };
  });
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Edit Transaction', exact: true })).toBeVisible();
  await expect(page.locator('#edit-amount')).toHaveValue('1500');
  await expect(page.getByRole('alert').filter({ hasText: 'previous values were restored' })).toBeVisible();
  expect(await getTransactionsFromStorage(page)).toEqual(before);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Potential duplicate for REPEATED GROCERY MARKET/ })).toHaveCount(2);
});

test('an old restore Undo cannot dismiss a recalculated warning', async ({ page, context }) => {
  await seedLedger(context, duplicateRows().map(row => ({ ...row, anomalyDismissed: true })));
  await page.goto('/transactions');
  await page.getByRole('button', { name: 'Potential duplicate for REPEATED GROCERY MARKET A', exact: true }).click();
  await page.getByRole('dialog', { name: 'Potential duplicate details', exact: true }).getByRole('button', { name: 'Restore', exact: true }).click();
  const undo = page.getByRole('button', { name: 'Undo', exact: true });
  await expect(undo).toBeVisible();
  // Keep the real toast alive while exercising the edit; do not replace its callback.
  const notification = page.locator('[data-sonner-toast]').filter({ hasText: 'Potential duplicate restored' });
  await notification.hover();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Edit REPEATED GROCERY MARKET A', exact: true }).click();
  await page.locator('#edit-desc').fill('REPEATED.GROCERY MARKET A');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await undo.click();
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: 'This transaction changed. Reopen its flag to review the current details.' })).toBeVisible();
  const rows = await getTransactionsFromStorage(page);
  expect(rows[0]).not.toHaveProperty('dismissedAnomalyTypes');
  expect(rows[0]).toMatchObject({ description: 'REPEATED.GROCERY MARKET A', anomalyDismissed: false, anomalyTypes: ['duplicate'] });
});
