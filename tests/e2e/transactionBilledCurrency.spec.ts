import { test, expect } from '@playwright/test';
import { setupTestContext } from './helpers/e2eHelpers';
import { bankRow, cardRow, INR, seedLedger, seedReview } from './helpers/uiFixtures';

const USD = { code: 'USD', symbol: '$', name: 'US Dollar' };
const CAD = { code: 'CAD', symbol: 'C$', name: 'Canadian Dollar' };

test('Transactions and Review show each billed currency while retaining an international original charge', async ({ context, page }) => {
  await setupTestContext(context);
  await context.addInitScript(currency => {
    localStorage.setItem('settings-storage', JSON.stringify({
      state: { currency }, version: 6,
    }));
  }, INR);

  const rows = [
    cardRow({ id: 'kwd', description: 'Dinar purchase', isInternational: true, originalAmount: 1.234,
      originalCurrency: { code: 'KWD', symbol: 'KD', name: 'Kuwaiti Dinar' } }),
    cardRow({ id: 'jpy', description: 'Yen purchase', isInternational: true, originalAmount: 125,
      originalCurrency: { code: 'JPY', symbol: '¥', name: 'Japanese Yen' } }),
    bankRow({ id: 'inr', merchant: 'Domestic market', description: 'Domestic market', amount: 319.51 }),
    bankRow({ id: 'usd', merchant: 'USD purchase', description: 'USD purchase', amount: 25, localCurrency: USD }),
    bankRow({ id: 'cad', merchant: 'CAD purchase', description: 'CAD purchase', amount: 25, localCurrency: CAD }),
    cardRow({ id: 'international', merchant: 'International purchase', description: 'International purchase reference',
      amount: 3431.14, localCurrency: INR, originalCurrency: USD, originalAmount: 38.60, isInternational: true }),
  ];
  await seedLedger(context, rows);
  await seedReview(context, rows, false, { statementType: 'credit_card' });

  await page.goto('/transactions');
  const transactionRow = (description: string) => page.locator('tbody tr').filter({ hasText: description });
  await expect(transactionRow('Dinar purchase').getByText('1.234 KWD', { exact: true })).toBeVisible();
  await expect(transactionRow('Yen purchase').getByText('125 JPY', { exact: true })).toBeVisible();
  await expect(transactionRow('Domestic market').locator('td').nth(3)).toContainText('-₹319.51');
  await expect(transactionRow('USD purchase').locator('td').nth(3)).toContainText('-$25 USD');
  await expect(transactionRow('CAD purchase').locator('td').nth(3)).toContainText('CAD');
  await expect(transactionRow('International purchase').locator('td').nth(3)).toContainText('-₹3,431.14');
  await expect(transactionRow('International purchase').locator('td').nth(2)).toContainText('38.60 USD');

  await page.goto('/review');
  const reviewRow = (description: string) => page.locator('tbody tr').filter({ hasText: description });
  await expect(reviewRow('Dinar purchase').getByText('1.234 KWD', { exact: true })).toBeVisible();
  await expect(reviewRow('Yen purchase').getByText('125 JPY', { exact: true })).toBeVisible();
  await expect(reviewRow('Domestic market').locator('td').nth(2)).toContainText('-₹319.51');
  await expect(reviewRow('USD purchase').locator('td').nth(2)).toContainText('-$25 USD');
  await expect(reviewRow('CAD purchase').locator('td').nth(2)).toContainText('CAD');
  await expect(reviewRow('International purchase').locator('td').nth(2)).toContainText('-₹3,431.14');
  await expect(reviewRow('International purchase').locator('td').nth(1)).toContainText('38.60 USD');

  await page.reload();
  await expect(reviewRow('USD purchase').locator('td').nth(2)).toContainText('-$25 USD');
  await expect(reviewRow('International purchase').locator('td').nth(1)).toContainText('38.60 USD');
});
