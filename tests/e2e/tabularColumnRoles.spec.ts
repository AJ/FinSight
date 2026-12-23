import { test, expect, type Page } from '@playwright/test';
import * as XLSX from 'xlsx';
import { seedLiveLLMSettings, getLiveLLMConfig } from './helpers/liveTestHelpers';
import { expectImportDashboard } from './helpers/importContracts';
import { getReviewSessionTransactions, getTransactionsFromStorage } from '../utils/storageHelpers';

type Cells = (string | number)[][];

async function upload(page: Page, format: 'csv' | 'xls' | 'xlsx', cells: Cells, date1904 = false) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Upload Statement', exact: true }).click();
  await expect(page.getByText('Upload Your Statement')).toBeVisible();
  const sheet = XLSX.utils.aoa_to_sheet(cells);
  const workbook = XLSX.utils.book_new();
  workbook.Workbook = { WBProps: { date1904 } };
  XLSX.utils.book_append_sheet(workbook, sheet, 'Transactions');
  const buffer = format === 'csv'
    ? Buffer.from(XLSX.utils.sheet_to_csv(sheet))
    : Buffer.from(XLSX.write(workbook, { type: 'buffer', bookType: format === 'xls' ? 'biff8' : 'xlsx' }));
  await page.locator('#file-upload').setInputFiles({ name: `tabular-column-roles.${format}`, mimeType: format === 'csv'
    ? 'text/csv' : format === 'xls' ? 'application/vnd.ms-excel' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer });
  await page.locator('#bank-statement').click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
}

async function confirmClassifications(page: Page) {
  // HTTP success alone can hide an unresolved response or keyword fallback.
  const staged = await getReviewSessionTransactions(page);
  expect(staged.length).toBeGreaterThan(0);
  for (const row of staged) {
    expect(row).toMatchObject({
      categorizedBy: 'ai', transactionSubType: 'purchase', localCurrency: { code: 'INR' },
    });
  }
  const rows = page.locator('tbody tr');
  for (let index = 0; index < await rows.count(); index++) {
    await rows.nth(index).getByRole('button').first().click();
    const dialog = page.getByRole('dialog');
    const debit = await dialog.locator('#edit-type').inputValue() === 'debit';
    const subtype = debit ? 'purchase' : 'income';
    const category = debit ? 'groceries' : 'income';
    await dialog.locator('#edit-subtype').selectOption(subtype);
    await dialog.locator('#edit-category').selectOption(category);
    const save = dialog.getByRole('button', { name: 'Save', exact: true });
    // Already-confirmed correct values need no empty save; unresolved values do.
    if (await save.isEnabled()) await save.click();
    else await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  }
}

test.beforeEach(async ({ context }) => {
  const config = getLiveLLMConfig();
  await seedLiveLLMSettings(context, { url: config.url || 'http://localhost:1234' });
});

test.describe('workbook date system', () => {
  test.use({ timezoneId: 'Pacific/Apia' });

  async function calendarDays(page: Page, key: 'review-session-v1' | 'transaction-storage') {
    return page.evaluate(key => {
      const data = JSON.parse((key === 'review-session-v1' ? sessionStorage : localStorage).getItem(key) || '{}');
      const rows: { date: string }[] = key === 'review-session-v1' ? data.transactions : data.state.transactions;
      return rows.map(row => {
        const date = new Date(row.date);
        return [date.getFullYear(), date.getMonth() + 1, date.getDate()];
      });
    }, key);
  }

  for (const format of ['xls', 'xlsx'] as const) {
    for (const date1904 of [false, true]) {
      test(`${format} workbook date system ${date1904 ? '1904' : '1900'} preserves days through real classification, review, save and reload`, async ({ page }) => {
        let receivedHttpSuccess = false;
        page.on('response', response => {
          if (response.request().method() === 'POST' && response.url().endsWith('/v1/chat/completions') && response.status() === 200) {
            receivedHttpSuccess = true;
          }
        });
        await upload(page, format, [['Date', 'Description', 'Debit Amount'],
          [date1904 ? 43889 : 45351, 'Grocery purchase leap day', 100],
          [date1904 ? 44195 : 45657, 'Grocery purchase year end', 200],
          [date1904 ? 44196 : 45658, 'Grocery purchase new year', 300],
          ['2025-02-28', 'Grocery purchase text date', 400]], date1904);
        await page.waitForURL('**/review', { timeout: 180000 });
        expect(receivedHttpSuccess).toBe(true);
        const expected = [[2024, 2, 29], [2024, 12, 31], [2025, 1, 1], [2025, 2, 28]];
        expect(await calendarDays(page, 'review-session-v1')).toEqual(expected);
        expect((await getReviewSessionTransactions(page)).map(row => [row.amount, row.type]))
          .toEqual([[100, 'debit'], [200, 'debit'], [300, 'debit'], [400, 'debit']]);
        await confirmClassifications(page);
        await page.getByRole('button', { name: 'Confirm & Import', exact: true }).click();
        await expectImportDashboard(page);
        await page.reload();
        expect(await calendarDays(page, 'transaction-storage')).toEqual(expected);
        expect((await getTransactionsFromStorage(page)).map(row => [row.amount, row.type]))
          .toEqual([[100, 'debit'], [200, 'debit'], [300, 'debit'], [400, 'debit']]);
      });
    }
  }

  test('a 1904 workbook date system still rejects unsupported dates and blocks a partial import', async ({ page }) => {
    await upload(page, 'xlsx', [['Date', 'Description', 'Debit Amount'],
      [43889, 'Grocery purchase valid date', 100], [100001, 'Unsupported date', 200]], true);
    await page.waitForURL('**/review', { timeout: 180000 });
    expect(await calendarDays(page, 'review-session-v1')).toEqual([[2024, 2, 29]]);
    await expect(page.getByText('Extraction incomplete', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Confirm & Import', exact: true })).toBeDisabled();
    expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
    await page.reload();
    await expect(page.getByRole('button', { name: 'Confirm & Import', exact: true })).toBeDisabled();
    expect(await calendarDays(page, 'review-session-v1')).toEqual([[2024, 2, 29]]);
  });
});

for (const format of ['csv', 'xlsx'] as const) {
  test(`${format}: explicit debit survives real upload, review, save and reload`, async ({ page }, testInfo) => {
    const classificationStatuses: number[] = [];
    page.on('response', response => {
      if (response.request().method() === 'POST' && response.url().endsWith('/v1/chat/completions')) {
        classificationStatuses.push(response.status());
      }
    });
    await upload(page, format, [['Date', 'Description', 'Debit Amount', 'Credit Limit'], ['2025-11-10', 'Grocery purchase USD', 100, 50000]]);
    await page.waitForURL('**/review', { timeout: 180000 });
    await testInfo.attach('real-local-classification-statuses', {
      body: JSON.stringify(classificationStatuses), contentType: 'application/json',
    });
    expect(classificationStatuses).toContain(200);
    expect((await getReviewSessionTransactions(page)).map(row => [row.amount, row.type])).toEqual([[100, 'debit']]);
    await expect(page.locator('tbody tr')).toHaveCount(1);
    await confirmClassifications(page);
    const confirm = page.getByRole('button', { name: 'Confirm & Import', exact: true });
    await expect(confirm).toBeEnabled();
    await confirm.click();
    await expectImportDashboard(page);
    await page.reload();
    const saved = await getTransactionsFromStorage(page);
    expect(saved[0].localCurrency).toMatchObject({ code: 'INR' });
    expect(saved.map(row => [row.amount, row.type, row.sourceType]))
      .toEqual([[100, 'debit', 'bank']]);
  });

  test(`${format}: conflicting billed currencies cannot reach Review`, async ({ page }) => {
    await upload(page, format, [['Date', 'Description', 'Amount', 'Currency'],
      ['2025-11-10', 'Purchase', -100, 'INR'], ['2025-11-11', 'Refund', 10, 'USD']]);
    await expect(page.getByText(/Conflicting billed currencies/)).toBeVisible();
    expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
    expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
  });

  test(`${format}: ambiguous monetary headers fail without saving or staging rows`, async ({ page }) => {
    await upload(page, format, [['Date', 'Description', 'Amount', 'Original Amount'], ['2025-11-10', 'Unsafe layout', 100, 1]]);
    await expect(page.getByText(/Ambiguous amount columns:/)).toBeVisible({ timeout: 30000 });
    expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
    expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
    await expect(page.getByRole('button', { name: 'Confirm & Import', exact: true })).toHaveCount(0);
  });
}

test('Dr/Cr text preserves both directions and incomplete rows cannot be confirmed', async ({ page }) => {
  await upload(page, 'csv', [['Date', 'Description', 'Amount', 'Dr/Cr'],
    ['2025-11-10', 'Grocery purchase', 100, 'DR'], ['2025-11-11', 'Salary received', 25, 'CR'],
    ['2025-11-12', 'Contradictory direction', 10, 'Debit/Credit']]);
  await page.waitForURL('**/review', { timeout: 180000 });
  expect((await getReviewSessionTransactions(page)).map(row => [row.amount, row.type]))
    .toEqual([[100, 'debit'], [25, 'credit']]);
  await expect(page.getByText('Extraction incomplete', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Confirm & Import', exact: true })).toBeDisabled();
  expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
});
