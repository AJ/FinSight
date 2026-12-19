import { test, expect } from '@playwright/test';
import { setupTestContext } from './helpers/e2eHelpers';
import { bankRow, cardStatement, seedLedger } from './helpers/uiFixtures';

test.describe('Statement-time boundaries', () => {
  test.use({ timezoneId: 'Asia/Kolkata' });
  test('uses today’s recorded bank balance immediately while excluding tomorrow’s balance', async ({ page, context }) => {
    await setupTestContext(context);
    await page.clock.setFixedTime(new Date('2026-10-28T06:30:00Z'));
    await seedLedger(context, [bankRow()], [{ ...cardStatement, statementDate: new Date('2026-10-27'), totalDue: 1000 }]);
    await page.goto('/dashboard');
    const summaries = [
      { id: 'older', closingBalanceDate: '2026-10-27', closingBalance: 2000 },
      { id: 'today', closingBalanceDate: '2026-10-28', closingBalance: 5000 },
      { id: 'future', closingBalanceDate: '2026-10-29', closingBalance: 9000 },
    ].map(row => ({ ...row, bankName: 'Test Bank', accountNumber: '1234', statementDate: row.closingBalanceDate,
      openingBalance: null, statementPeriodStart: null, statementPeriodEnd: null }));
    await page.evaluate(summaries => {
      const stored = JSON.parse(localStorage.getItem('transaction-storage') ?? 'null');
      stored.state.bankSummaries = summaries;
      localStorage.setItem('transaction-storage', JSON.stringify(stored));
    }, summaries);
    for (let attempt = 0; attempt < 2; attempt++) {
      await page.reload();
      await expect(page.getByRole('status', { name: 'Estimated net position amount' })).toHaveText('₹4,000');
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('transaction-storage') ?? 'null').state.bankSummaries)).toEqual(summaries);
    }
  });
  test('same-day past statements contribute to net position and statement figures; future instants do not', async ({ page, context }) => {
    await setupTestContext(context);
    await page.clock.setFixedTime(new Date('2026-10-28T06:30:00Z'));
    await seedLedger(context, [bankRow()], [
      { ...cardStatement, id: 'past-today', statementDate: new Date('2026-10-28T00:00:00Z'), totalDue: 1000, interestCharged: 12 },
      { ...cardStatement, id: 'future-today', cardLastFour: '5678', statementDate: new Date('2026-10-28T12:30:00Z'), totalDue: 9000, interestCharged: 999 },
    ]);
    await page.goto('/dashboard');
    await page.evaluate(() => {
      const stored = JSON.parse(localStorage.getItem('transaction-storage') ?? 'null');
      stored.state.bankSummaries = [{ id: 'bank-snapshot', bankName: 'Test Bank', accountNumber: '1234',
        statementDate: '2026-10-27', closingBalanceDate: '2026-10-27', closingBalance: 5000 }];
      localStorage.setItem('transaction-storage', JSON.stringify(stored));
    });
    await page.reload();
    await expect(page.getByRole('status', { name: 'Estimated net position amount' })).toHaveText('₹4,000');
    await page.goto('/credit-cards');
    await page.getByRole('tab', { name: 'Statements & Charges', exact: true }).click();
    await page.getByRole('button', { name: 'Statement figures', exact: true }).click();
    await expect(page.getByRole('dialog').getByText('Interest', { exact: true })).toHaveCount(1);
    await expect(page.getByRole('dialog').getByText('₹12', { exact: true })).toBeVisible();
    await expect(page.getByRole('dialog').getByText('₹999', { exact: true })).toHaveCount(0);
  });
});
