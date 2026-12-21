import { expect, test } from '@playwright/test';
import { TransactionType } from '@/models/TransactionType';
import { setupTestContext } from './helpers/e2eHelpers';
import { bankRow, cardRow, cardStatement, seedLedger } from './helpers/uiFixtures';

test.beforeEach(async ({ context }) => setupTestContext(context));

test('card activity explains a damaged type without inventing a credit or hiding a real refund', async ({ page, context }) => {
  await seedLedger(context, [
    cardRow({ amount: 150 }),
    cardRow({ id: 'refund', amount: 30, type: TransactionType.Credit, transactionSubType: 'refund' }),
    cardRow({ id: 'damaged', amount: 900, transactionSubType: 'adjustment', category: 'adjustment' }),
  ], [cardStatement]);
  await page.goto('/transactions');
  // A normal edit cannot produce this invalid type. Exercise actual storage restoration.
  await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('transaction-storage')!);
    saved.state.transactions.find((row: { id: string }) => row.id === 'damaged').type = 'invalid';
    localStorage.setItem('transaction-storage', JSON.stringify(saved));
  });
  await page.goto('/credit-cards');
  await page.getByRole('button', { name: /View details for .*1234/ }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('3 transactions', { exact: true })).toBeVisible();
  await expect(dialog.getByText(/1 transaction was excluded from both totals/)).toBeVisible();
  for (const [name, amount] of [['Debits', '₹150'], ['Credits', '₹30']]) {
    const column = dialog.getByRole('region', { name, exact: true });
    await expect(column).toContainText(name + ' · 1 transaction');
    await expect(column.getByText(amount, { exact: true })).toHaveCount(2);
  }
  await expect(dialog).not.toContainText('₹900');
  await dialog.getByRole('button', { name: 'Close card details' }).click();
  await expect(dialog).toBeHidden();
});

for (const [scenario, income, purchase, rate, cash] of [
  ['a closing-day purchase and later salary', 1000, 600, '40.0% net cash rate', '₹400'],
  ['bank payments above income', 1000, 1200, '-20.0% net cash rate', '-₹200'],
  ['a closing-day purchase without receipts', 0, 600, 'Net cash rate unavailable', '-₹600'],
  ['later salary and only card spending', 1000, 0, '100.0% net cash rate', '₹1,000'],
] as const) {
  test('Dashboard keeps the recorded balance separate from ' + scenario, async ({ page, context }) => {
    const rows = [cardRow({ amount: 700, date: '2025-11-12T12:00:00Z' })];
    if (purchase) rows.push(bankRow({ amount: purchase, date: '2025-11-10T12:00:00Z' }));
    if (income) rows.push(bankRow({ id: 'salary', date: '2025-11-11T12:00:00Z', amount: income,
      description: 'Salary', merchant: 'Employer', type: TransactionType.Credit, transactionSubType: 'income', category: 'income' }));
    await seedLedger(context, rows);
    await page.goto('/transactions');
    await page.evaluate(() => {
      const saved = JSON.parse(localStorage.getItem('transaction-storage')!);
      saved.state.bankSummaries = [{ id: 'closing', bankName: 'Example Bank', accountNumber: '1234',
        closingBalance: 5000, closingBalanceDate: '2025-11-10', statementDate: '2025-11-10' }];
      localStorage.setItem('transaction-storage', JSON.stringify(saved));
    });
    await page.goto('/dashboard');
    await expect(page.getByRole('status', { name: 'Estimated net position amount' })).toHaveText('₹5,000');
    const rateLabel = page.getByText(rate, { exact: true });
    await expect(rateLabel).toBeVisible();
    await expect(rateLabel.locator('..').getByText(cash, { exact: true })).toBeVisible();
  });
}
