import { test, expect } from '@playwright/test';
import { mockCategorizationAPI, setupTestContext, uploadFile } from './helpers/e2eHelpers';

test('a completed statement import asks before leaving an edited Budget plan', async ({ context, page }) => {
  await setupTestContext(context);
  await mockCategorizationAPI(context);
  await page.goto('/budget?tab=plan&month=2026-04');
  const total = page.getByLabel('Total Budget');
  await total.fill('321');
  await expect(total).toHaveValue('321');

  await uploadFile(page, 'tests/fixtures/duplicate-bank-import.csv', { statementType: 'bank' });
  const prompt = page.getByRole('dialog', { name: 'Unsaved changes' });
  await expect(prompt).toBeVisible();
  await prompt.getByRole('button', { name: 'Cancel' }).click();
  await expect(total).toHaveValue('321');

  await page.getByRole('button', { name: 'Open Review' }).click();
  await prompt.getByRole('button', { name: 'Discard' }).click();
  await expect(page).toHaveURL('/review');
  await expect(page.getByText('GROCERY PURCHASE', { exact: true }).first()).toBeVisible();

  await page.goBack();
  await expect(total).toHaveValue('');
});
