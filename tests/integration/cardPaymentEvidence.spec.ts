import { expect, test } from '@playwright/test';
import { setupTestContext } from '../e2e/helpers/e2eHelpers';
import { bankRow, cardRow, cardStatement, seedLedger } from '../e2e/helpers/uiFixtures';
import { TransactionType } from '@/models/TransactionType';

test('refunds, cashback and marking a bill Paid do not establish a payment score', async ({ page, context }) => {
  await setupTestContext(context);
  await page.clock.setFixedTime(new Date('2025-12-15T06:30:00Z'));
  await seedLedger(context, [
    bankRow(), cardRow(),
    cardRow({ id: 'refund', description: 'Purchase returned', type: TransactionType.Credit,
      transactionSubType: 'refund', amount: 900 }),
    cardRow({ id: 'reward', description: 'Card cashback', type: TransactionType.Credit,
      transactionSubType: 'rewards', category: 'cashback', amount: 100 }),
  ], [{ ...cardStatement, previousBalance: 0, purchasesAndCharges: 2000, paymentsReceived: 1000,
    totalDue: 1000, minimumDue: 50, availableCredit: 99000, lateFee: 0, interestCharged: null }]);

  const checkDashboard = async () => {
    await page.goto('/dashboard');
    await expect(page.getByText('Score not available', { exact: true })).toBeVisible();
    await expect(page.getByText('Payments', { exact: true })).toHaveCount(0);
  };
  const checkHistory = async (paid: boolean) => {
    await page.goto('/credit-cards');
    await expect(page.getByText('Payment history cannot be established.', { exact: true })).toBeVisible();
    await page.getByRole('tab', { name: 'Statements & Charges' }).click();
    const group = page.getByRole('button', { name: /HDFC.*1234/ });
    await expect(group).toContainText(paid ? '1/1 Paid' : '0/1 Paid');
    await group.click();
    await expect(page.getByRole('button', { name: paid ? 'Unpaid' : 'Paid', exact: true })).toBeVisible();
  };
  await checkDashboard();
  await checkHistory(false);
  await page.getByRole('button', { name: 'Statement figures' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Interest', { exact: true }).locator('..')).toContainText('Not recorded');
  await expect(dialog.getByText('Late fee', { exact: true }).locator('..')).toContainText('₹0');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Paid', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Unpaid', exact: true })).toBeVisible();
  await page.reload();
  await checkHistory(true);
  await checkDashboard();
  await checkHistory(true);
  await page.getByRole('button', { name: 'Unpaid', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Paid', exact: true })).toBeVisible();
  await checkHistory(false);
  await checkDashboard();
});
