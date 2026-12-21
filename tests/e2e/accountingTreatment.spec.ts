import { expect, test } from '@playwright/test';
import { TransactionType } from '@/models/TransactionType';
import { setupTestContext } from './helpers/e2eHelpers';
import { bankRow, seedLedger } from './helpers/uiFixtures';

test('only the confirmed dividend appears as income after editing two investment receipts', async ({ context, page }) => {
  await setupTestContext(context);
  const receipt = bankRow({
    id: 'distribution', description: 'Fund distribution', merchant: 'River Fund',
    type: TransactionType.Credit, transactionSubType: 'investment', category: 'investment',
  });
  await seedLedger(context, [receipt, { ...receipt, id: 'redemption', description: 'Fund redemption', amount: 25000 }]);
  await page.goto('/transactions');
  const distribution = page.getByRole('button', { name: 'Edit Fund distribution', exact: true });
  const redemption = page.getByRole('button', { name: 'Edit Fund redemption', exact: true });
  const explanation = page.locator('#edit-accounting-treatment');
  const save = page.getByRole('button', { name: 'Save', exact: true });
  await distribution.click();
  await expect(explanation).toContainText('Investment proceeds received. Included in bank inflow, not income or spending.');
  await page.locator('#edit-category').selectOption('');
  await expect(explanation).toContainText('Select a category');
  await expect(save).toBeDisabled();
  await page.locator('#edit-category').selectOption('dividends');
  await expect(explanation).toContainText('Dividends received. Included in income and bank inflow.');
  await save.click();
  await expect(explanation).toBeHidden();
  await page.reload();
  await expect(redemption).toBeVisible();
  await page.getByRole('combobox').filter({ hasText: 'All Types' }).click();
  await page.getByRole('option', { name: 'Income', exact: true }).click();
  await expect(redemption).toHaveCount(0);
  await distribution.click();
  await expect(page.locator('#edit-category')).toHaveValue('dividends');
  await expect(explanation).toContainText('Dividends received. Included in income and bank inflow.');
});
