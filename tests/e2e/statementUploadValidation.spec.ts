import { expect, test, type Page } from '@playwright/test';
import { jsPDF } from 'jspdf';
import { setupTestContext } from './helpers/e2eHelpers';
import { getTransactionsFromStorage } from '../utils/storageHelpers';

async function expectNoImport(page: Page) {
  await expect(page).toHaveURL(/\/$/);
  expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
  expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
}

test.beforeEach(async ({ context, page }) => {
  await setupTestContext(context);
  await page.goto('/');
  await page.getByRole('button', { name: 'Upload Statement', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Upload Your Statement' })).toBeVisible();
});

test('rejects an unsupported file before type selection and lets the user select a CSV', async ({ page }) => {
  const input = page.locator('#file-upload');
  const rejection = page.waitForEvent('dialog').then(async dialog => {
    const message = dialog.message();
    await dialog.accept();
    return message;
  });
  await input.setInputFiles({
    name: 'statement.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Date,Description,Amount\n2025-10-03,Example merchant,-10'),
  });

  expect(await rejection).toBe('Please upload a valid file (CSV, PDF, XLS, or XLSX)');
  await expect(page.getByRole('button', { name: 'Continue', exact: true })).toHaveCount(0);
  await expectNoImport(page);

  await input.setInputFiles('tests/fixtures/bank_clean.csv');
  const continueButton = page.getByRole('button', { name: 'Continue', exact: true });
  await expect(continueButton).toBeVisible();
  await page.locator('#bank-statement').click();
  await expect(continueButton).toBeEnabled();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(continueButton).toHaveCount(0);
  await expectNoImport(page);
});

for (const rejection of [
  {
    name: 'a PDF with an incompatible MIME type',
    fileName: 'statement.pdf',
    mimeType: 'text/plain',
    size: 10,
    message: 'File content does not match its extension. Please upload a valid file.',
  },
  {
    name: 'a CSV over the upload limit',
    fileName: 'statement.csv',
    mimeType: 'text/csv',
    size: 10 * 1024 * 1024 + 1,
    message: 'File is too large. Maximum size is 10 MB.',
  },
]) {
  test(`rejects ${rejection.name} when dropped onto Upload`, async ({ page }) => {
    const transfer = await page.evaluateHandle(({ fileName, mimeType, size }) => {
      const data = new DataTransfer();
      data.items.add(new File([new Uint8Array(size)], fileName, { type: mimeType }));
      return data;
    }, rejection);
    const dialog = page.waitForEvent('dialog').then(async alert => {
      const message = alert.message();
      await alert.accept();
      return message;
    });
    await page.getByText('Drag and drop your file here, or click to browse', { exact: true })
      .dispatchEvent('drop', { dataTransfer: transfer });

    expect(await dialog).toBe(rejection.message);
    await expect(page.getByRole('button', { name: 'Continue', exact: true })).toHaveCount(0);
    await expectNoImport(page);
  });
}

test('a PDF without extractable text explains the error and leaves Upload available', async ({ page }) => {
  const pdf = new jsPDF();
  pdf.rect(15, 15, 50, 20);
  const generationRequests: string[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && /\/(chat\/completions|api\/chat|api\/generate)$/.test(new URL(request.url()).pathname)) {
      generationRequests.push(request.url());
    }
  });

  await page.locator('#file-upload').setInputFiles({
    name: 'textless-statement.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from(pdf.output('arraybuffer')),
  });
  await page.locator('#bank-statement').click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();

  const upload = page.getByRole('dialog', { name: 'Upload Statement', exact: true });
  await expect(upload.getByRole('alert')).toHaveText("Error: No text found in file. If it's a scanned PDF, try a text-based PDF instead.");
  await expect(page.getByRole('heading', { name: 'Upload Your Statement' })).toBeVisible();
  await expectNoImport(page);
  expect(generationRequests).toEqual([]);
  await page.locator('#file-upload').setInputFiles('tests/fixtures/duplicate-bank-import.csv');
  await expect(page.locator('#bank-statement')).toBeVisible();
  await expect(upload.getByRole('alert')).toHaveCount(0);
});
