import { test, expect } from '@playwright/test';
import { setupTestContext, freezeBrowserDate } from '../e2e/helpers/e2eHelpers';

test.beforeEach(async ({ context }) => {
  await setupTestContext(context);
  await freezeBrowserDate(context, '2025-06-15');
});

test('period comparison reconciles refunds and cashback after persistence and exposes its percentage explanation', async ({ page }) => {
  await page.goto('/credit-cards');
  await page.evaluate(() => {
    const currency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
    const transactions = [
      { id: 'purchase', amount: 1000, type: 'debit', transactionSubType: 'purchase', category: 'groceries' },
      { id: 'refund', amount: 200, type: 'credit', transactionSubType: 'refund', category: 'groceries' },
      { id: 'cashback', amount: 50, type: 'credit', transactionSubType: 'rewards', category: 'cashback' },
      { id: 'payment', amount: 900, type: 'credit', transactionSubType: 'debt', category: 'cc_bill_payment' },
    ].map(row => ({ ...row, description: row.id, date: '2025-06-10', localCurrency: currency, sourceType: 'credit_card' }));
    localStorage.setItem('transaction-storage', JSON.stringify({ state: { transactions, bankSummaries: [], selectedIds: [] }, version: 4 }));
    // Include a statement to exercise both the card-balance and spending views.
    localStorage.setItem('credit-card-storage', JSON.stringify({ state: { statements: [{
      id: 'statement', cardIssuer: 'Issuer', cardLastFour: '1234', fileName: 'test',
      statementDate: '2025-06-12', parseDate: '2025-06-12', paymentDueDate: '2025-07-02',
      statementPeriod: { start: '2025-05-13', end: '2025-06-12' }, totalDue: 750,
      minimumDue: 50, creditLimit: 10000, availableCredit: 9250, previousBalance: 0,
      purchasesAndCharges: 1000, paymentsReceived: 1150, isPaid: false,
    }] }, version: 0 }));
  });
  for (let reload = 0; reload < 2; reload++) {
    await page.reload();
    await page.getByRole('tab', { name: 'Cards', exact: true }).click();
    const byCard = page.getByRole('tabpanel', { name: 'Cards', exact: true })
      .locator('[data-slot="card"]').filter({ has: page.getByText('By Card', { exact: true }) });
    await expect(byCard).toContainText('Net card spending');
    await expect(byCard.getByText('₹750', { exact: true })).toHaveCount(2);
    await expect(byCard).toContainText('3 spending transactions · Apr 2025 - Jun 2025');
    await expect(byCard.getByText('₹50', { exact: true }).last()).toBeVisible();
    await expect(byCard).toContainText('Included in net spending');
    await expect(byCard).not.toContainText('-₹50');
    await byCard.getByRole('button', { name: 'How cashback affects spending' }).focus();
    await expect(page.getByRole('tooltip', { name: /Cashback reduces net card spending/ })).toBeVisible();
    await page.keyboard.press('Escape');
    await byCard.getByRole('button', { name: 'How cashback affects spending' }).blur();
    await expect(page.getByRole('tooltip', { name: /Cashback reduces net card spending/ })).toBeHidden();
    if (reload === 0) await byCard.screenshot({ path: 'output/playwright/by-card-spending-summary.png' });
    await page.getByRole('tab', { name: 'Spending', exact: true }).click();
    const comparison = page.getByRole('tabpanel', { name: 'Spending', exact: true })
      .locator('[data-slot="card"]').filter({ has: page.getByText('Period Comparison', { exact: true }) });
    await expect(comparison).toContainText('₹750');
    await expect(comparison).toContainText('N/A');
    await expect(comparison).toContainText('No spending recorded');
    await expect(comparison).toContainText('₹800');
    await expect(comparison).toContainText('Cashback deduction');
    await expect(comparison).toContainText('-₹50');
    await expect(comparison).not.toContainText('₹900');
    await expect(comparison).not.toContainText('0.0%');
    await comparison.getByRole('button', { name: 'Percentage change unavailable' }).first().focus();
    await expect(page.getByRole('tooltip', { name: /No spending was recorded in the previous period/ })).toBeVisible();
    await page.keyboard.press('Escape');
    if (reload === 0) await comparison.screenshot({ path: 'output/playwright/credit-card-period-comparison-calendar.png' });
  }
  await page.evaluate(() => {
    const stored = JSON.parse(localStorage.getItem('transaction-storage')!);
    const template = stored.state.transactions[0];
    stored.state.transactions.push(
      { ...template, id: 'historical-previous', date: '2024-09-10', amount: 100 },
      { ...template, id: 'historical-current', date: '2024-10-10', amount: 200 },
    );
    localStorage.setItem('transaction-storage', JSON.stringify(stored));
  });
  await page.reload();
  await page.getByRole('tab', { name: 'Spending', exact: true }).click();
  const comparison = page.getByRole('tabpanel', { name: 'Spending', exact: true })
    .locator('[data-slot="card"]').filter({ has: page.getByText('Period Comparison', { exact: true }) });
  await expect(page.getByRole('combobox', { name: 'Ending month' })).toContainText('Jun 2025');
  await expect(comparison).toContainText('Month in progress');
  await page.getByRole('combobox', { name: 'Period length' }).click();
  await page.getByRole('option', { name: '1 month', exact: true }).click();
  await page.getByRole('combobox', { name: 'Ending month' }).click();
  await page.getByRole('option', { name: 'Oct 2024', exact: true }).click();
  await expect(comparison).toContainText('Sep 2024');
  await expect(comparison).toContainText('₹200');
  await expect(comparison).toContainText('+₹100');
  await expect(comparison).toContainText('+100.0%');
  await expect(comparison).not.toContainText('Month in progress');
  const previousAmount = comparison.getByText('Previous net spending', { exact: true }).locator('..').getByText('₹100', { exact: true });
  const currentAmount = comparison.getByText('Current net spending', { exact: true }).locator('..').getByText('₹200', { exact: true });
  const changeAmount = comparison.getByText('Change', { exact: true }).first().locator('..').getByText('+₹100', { exact: true });
  const bounds = await Promise.all([previousAmount.boundingBox(), currentAmount.boundingBox(), changeAmount.boundingBox()]);
  expect(Math.max(...bounds.map(box => box!.y)) - Math.min(...bounds.map(box => box!.y))).toBeLessThan(2);
  await page.getByRole('combobox', { name: 'Period length' }).click();
  await page.getByRole('option', { name: '12 months', exact: true }).click();
  await expect(comparison).toContainText('Nov 2023 - Oct 2024');
  await expect(comparison).toContainText('Nov 2022 - Oct 2023');
  await expect(comparison).toContainText('₹300');
  await page.getByRole('combobox', { name: 'Period length' }).click();
  await page.getByRole('option', { name: '3 months', exact: true }).click();
  await expect(comparison).toContainText('Aug 2024 - Oct 2024');
  await expect(comparison).toContainText('May 2024 - Jul 2024');
  await expect(comparison).toContainText('₹300');
  await page.getByRole('combobox', { name: 'Period length' }).click();
  await page.getByRole('option', { name: '6 months', exact: true }).click();
  await expect(comparison).toContainText('May 2024 - Oct 2024');
  await expect(comparison).toContainText('Nov 2023 - Apr 2024');
  await page.getByRole('combobox', { name: 'Ending month' }).click();
  await page.getByRole('option', { name: 'Dec 2024', exact: true }).click();
  await page.getByRole('combobox', { name: 'Period length' }).click();
  await page.getByRole('option', { name: '1 month', exact: true }).click();
  await expect(comparison.getByText('No spending recorded', { exact: true })).toHaveCount(2);
  await expect(comparison.getByText('No spending recorded in either period.', { exact: true })).toBeVisible();
  await expect(comparison).toContainText('N/A');
  await page.setViewportSize({ width: 390, height: 844 });
  await comparison.screenshot({ path: 'output/playwright/credit-card-period-comparison-calendar-mobile.png' });
});

test('distinguishes a full refund from a missing category and explains both percentages', async ({ page }) => {
  await page.goto('/credit-cards');
  await page.evaluate(() => {
    const localCurrency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
    const transactions = [
      { amount: 10.1 }, { amount: 20.2 }, { amount: 30.3, refund: true },
      { amount: 100, current: true }, { amount: 60, current: true, dining: true },
    ].map((row, i) => ({
      id: String(i), description: row.dining ? 'Bistro' : 'Market', localCurrency,
      date: row.current ? '2025-06-10' : '2025-03-10', sourceType: 'credit_card',
      type: row.refund ? 'credit' : 'debit', transactionSubType: row.refund ? 'refund' : 'purchase',
      amount: row.amount, category: row.dining ? 'dining' : 'groceries',
    }));
    localStorage.setItem('transaction-storage', JSON.stringify({ state: { transactions, bankSummaries: [], selectedIds: [] }, version: 4 }));
  });
  await page.reload();
  await page.getByRole('tab', { name: 'Spending', exact: true }).click();
  const card = page.locator('[data-slot="card"]').filter({ has: page.getByText('Period Comparison', { exact: true }) });
  await expect(card.getByText('Previous net spending').locator('..')).toContainText('₹0');
  await expect(card).not.toContainText('-₹0');
  await expect(card.getByText('Change', { exact: true }).locator('..')).toContainText('+₹160');
  for (const [name, amount, reason] of [
    ['Groceries', '+₹100', /Net spending in the previous period was zero/],
    ['Dining', '+₹60', /No spending was recorded in this category/],
  ] as const) {
    const row = card.getByRole('row', { name });
    await expect(row).toContainText(amount);
    const info = row.getByRole('button', { name: 'Percentage change unavailable' });
    await expect(info).toHaveText('N/A');
    await info.focus();
    await expect(page.getByRole('tooltip', { name: reason })).toBeVisible();
    await page.keyboard.press('Escape');
  }
  await card.getByRole('button', { name: 'Current', exact: true }).click();
  await expect(card.getByRole('rowheader').first()).toHaveText('Dining');
  await card.getByRole('button', { name: 'Bar chart' }).click();
  await expect(card.locator('canvas')).toBeVisible();
});
