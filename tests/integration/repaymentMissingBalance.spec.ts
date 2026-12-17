import { test, expect } from '@playwright/test';
import { setupTestContext, freezeBrowserDate } from '../e2e/helpers/e2eHelpers';

test('repayment planning cannot declare a card paid when its balance is unknown', async ({ context, page }) => {
  await setupTestContext(context);
  await freezeBrowserDate(context, '2026-04-20');
  await context.addInitScript(() => localStorage.setItem('credit-card-storage', JSON.stringify({
    state: { statements: [{
      id: 'missing', fileName: 'card.pdf', cardIssuer: 'HDFC', cardLastFour: '1234',
      statementDate: '2026-04-05', paymentDueDate: '2026-04-25', parseDate: '2026-04-06',
      statementPeriod: { start: '2026-03-01', end: '2026-03-31' },
      totalDue: null, minimumDue: null, creditLimit: null, isPaid: false,
    }] }, version: 0,
  })));
  await page.goto('/credit-cards');
  await page.getByRole('tab', { name: /repayment strategy/i }).click();
  await page.getByLabel('Monthly payment budget', { exact: true }).fill('1000');
  await expect(page.getByRole('region', { name: 'Repayment results', exact: true })).toContainText('A complete plan needs every card’s recorded balance and minimum payment.');
  await expect(page.getByText('Your estimated result', { exact: true })).toHaveCount(0);
  await expect(page.getByText(/All recorded card balances are paid/)).toHaveCount(0);
});
