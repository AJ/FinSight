import { expect, test } from '@playwright/test';
import { jsPDF } from 'jspdf';
import { installLLMBoundary } from '../mocks/browserLlmBoundary';
import { setupTestContext, waitForUploadCompletion } from './helpers/e2eHelpers';
import { getReviewSession } from './helpers/liveTestHelpers';
import { bankRow, seedReview } from './helpers/uiFixtures';

test('Review distinguishes a date matching neither reading of the printed date after reload', async ({ page, context }) => {
  await setupTestContext(context);
  await installLLMBoundary(page, stage => {
    if (stage === 'summary') return JSON.stringify({ openingBalance: 100, closingBalance: 88 });
    if (stage === 'transactions') return JSON.stringify({ transactions: [{
      date: '2025-01-02', sourceDateText: '04.07.2025', sourceLine: 7, amount: 12, type: 'debit', description: 'River Cafe',
    }] });
    if (stage === 'categorization') return '[]';
    throw new Error('Unexpected request ' + stage);
  }, 16384);
  const pdf = new jsPDF();
  pdf.setFontSize(12);
  pdf.text(['Example Bank Statement', 'Account: 12345678', 'Currency: INR',
    'Opening balance: 100.00', 'Closing balance: 88.00',
    'Date                 Description                       Debit       Credit',
    '04.07.2025       River Cafe                         12.00'], 15, 20);
  await page.goto('/');
  await page.getByRole('button', { name: 'Upload Statement', exact: true }).click();
  await page.locator('#file-upload').setInputFiles({ name: 'date.pdf', mimeType: 'application/pdf',
    buffer: Buffer.from(pdf.output('arraybuffer')) });
  await page.locator('#bank-statement').click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await waitForUploadCompletion(page, 60000);
  expect((await getReviewSession(page))?.transactions[0].reviewReasons).toContain('date_mismatch');
  await page.reload();
  await page.getByRole('button', { name: /Review flags for River Cafe/ }).click();
  const details = page.getByRole('dialog', { name: 'Review details' });
  for (const text of ['Imported date conflicts with the printed date', '04.07.2025', '02 Jan 2025', 'Mismatch']) {
    await expect(details.getByText(text, { exact: true })).toBeVisible();
  }
  await expect(details.getByText('Date interpretation uncertain', { exact: true })).toHaveCount(0);
});

test('correcting a mismatch keeps unrelated warnings and the copied date', async ({ page, context }) => {
  await setupTestContext(context);
  await seedReview(context, [bankRow({ id: 'mismatch', description: 'RIVER CAFE', date: '2025-01-02T00:00:00.000Z',
    sourceDateText: '04.07.2025', reviewReasons: ['date_mismatch', 'source_line_missing'] })], false, { format: 'pdf' });
  await page.goto('/review');
  await page.getByRole('button', { name: 'Review flags for RIVER CAFE' }).click();
  await page.getByRole('button', { name: 'Edit transaction', exact: true }).click();
  await page.locator('#edit-date').fill('2025-07-04');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(async () => (await getReviewSession(page))?.transactions[0].reviewReasons).toEqual(['source_line_missing']);
  await page.reload();
  const row = (await getReviewSession(page))?.transactions[0];
  expect(row?.sourceDateText).toBe('04.07.2025');
  expect(row?.date).toBe(await page.evaluate(() => new Date(2025, 6, 4).toISOString()));
  expect(row?.reviewReasons).toEqual(['source_line_missing']);
});
