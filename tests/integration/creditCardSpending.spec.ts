import { test, expect } from '@playwright/test';
import { setupTestContext, freezeBrowserDate } from '../e2e/helpers/e2eHelpers';

test.beforeEach(async ({ context }) => {
  await setupTestContext(context);
  await freezeBrowserDate(context, '2025-06-15');
});

test('spending reconciles signed groups and survives reload without counting card payments', async ({ page }) => {
  await page.goto('/credit-cards');
  await page.evaluate(() => {
    const currency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
    const rows = [
      { id: 'purchase', description: 'Market reference 123', merchant: 'Market', amount: 1000, type: 'debit', transactionSubType: 'purchase', category: 'groceries' },
      { id: 'refund', description: 'Returned purchase reference 456', merchant: 'market', amount: 200, type: 'credit', transactionSubType: 'refund', category: 'groceries' },
      { id: 'refund-only', description: 'Hotel', amount: 100, type: 'credit', transactionSubType: 'refund', category: 'travel' },
      { id: 'cashback', description: 'Cashback', amount: 50, type: 'credit', transactionSubType: 'rewards', category: 'cashback' },
      { id: 'payment', description: 'Payment received', amount: 900, type: 'credit', transactionSubType: 'debt', category: 'cc_bill_payment' },
    ].map(row => ({ ...row, date: '2025-05-10', localCurrency: currency, sourceType: 'credit_card' }));
    localStorage.setItem('transaction-storage', JSON.stringify({ state: {
      transactions: rows, bankSummaries: [], selectedIds: [],
    }, version: 4 }));
    localStorage.setItem('credit-card-storage', JSON.stringify({ state: { statements: [{
      id: 'statement', cardIssuer: 'Issuer', cardLastFour: '1234', fileName: 'statement',
      statementDate: '2025-06-01', parseDate: '2025-06-01', paymentDueDate: '2025-06-20',
      statementPeriod: { start: '2025-05-01', end: '2025-05-31' }, totalDue: 650,
      minimumDue: 100, creditLimit: 10000, availableCredit: 9350, isPaid: false,
    }] }, version: 0 }));
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.reload();
    await page.getByRole('tab', { name: 'Cards', exact: true }).click();
    const endingMonth = page.getByRole('combobox', { name: 'Ending month', exact: true });
    await expect(endingMonth).toHaveText('Jun 2025');
    await endingMonth.click();
    await page.getByRole('option', { name: 'May 2025', exact: true }).click();
    const cards = page.getByRole('tabpanel', { name: 'Cards', exact: true });
    const byCard = cards.locator('[data-slot="card"]').filter({ has: page.getByText('By Card', { exact: true }) });
    await expect(byCard).toContainText('₹650');
    await expect(byCard).toContainText('4 spending transactions · Mar 2025 - May 2025');
    await expect(byCard).toContainText('Included in net spending');
    await expect(byCard).not.toContainText('-₹50');
    await expect(byCard.getByText('₹50', { exact: true })).toBeVisible();
    await expect(cards).toContainText('Unknown card');
    await page.getByRole('tab', { name: 'Spending', exact: true }).click();
    await expect(endingMonth).toHaveText('May 2025');
    const spending = page.getByRole('tabpanel', { name: 'Spending', exact: true });
    const breakdown = spending.locator('[data-slot="card"]').filter({ has: page.getByText('Spending Breakdown', { exact: true }) });
    await breakdown.getByRole('button', { name: 'Table', exact: true }).click();
    await expect(breakdown.getByRole('row').filter({ has: page.getByRole('rowheader', { name: 'Groceries', exact: true }) })).toContainText('₹800');
    await expect(breakdown.getByRole('row').filter({ has: page.getByRole('rowheader', { name: 'Travel', exact: true }) })).toContainText('-₹100');
    await expect(breakdown.getByLabel('Analysis reconciliation')).toContainText('Net card spending₹650');
    await page.getByRole('combobox', { name: 'Group by', exact: true }).click();
    await page.getByRole('option', { name: 'Merchant', exact: true }).click();
    const market = breakdown.getByRole('row').filter({ has: page.getByRole('rowheader', { name: 'market', exact: true }) });
    await expect(market).toContainText('₹800');
    await expect(market).toContainText('2');
    await expect(breakdown.getByRole('table')).not.toContainText('reference 123');
    await expect(breakdown.getByRole('table')).not.toContainText('reference 456');
    await expect(breakdown.getByRole('table')).not.toContainText('Payment received');
    await expect(breakdown.getByRole('rowheader', { name: 'Cashback', exact: true })).toHaveCount(0);
    await expect(breakdown.getByRole('row').filter({ has: page.getByRole('rowheader', { name: 'Hotel', exact: true }) })).toContainText('-₹100');
  }
});

test('the monthly trend distinguishes missing activity from purchases fully refunded', async ({ page }) => {
  await page.goto('/credit-cards');
  await page.evaluate(() => {
    const transactions = [75, 0.1, 0.2, 0.3].map((amount, index) => ({
      id: 'trend-' + index, amount, date: index ? '2025-06-10' : '2025-04-10',
      description: 'Market ' + index, category: 'groceries', sourceType: 'credit_card',
      type: index === 3 ? 'credit' : 'debit', transactionSubType: index === 3 ? 'refund' : 'purchase',
      localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
    }));
    localStorage.setItem('transaction-storage', JSON.stringify({
      state: { transactions, bankSummaries: [], selectedIds: [] }, version: 4,
    }));
  });
  await page.reload();
  await page.getByRole('tab', { name: 'Spending', exact: true }).click();
  const trend = page.locator('[data-slot="card"]').filter({ has: page.getByText('Monthly Spending Trend', { exact: true }) });
  const chart = trend.locator('svg.recharts-surface').first();
  await chart.scrollIntoViewIfNeeded();
  const box = await chart.boundingBox();
  if (!box) throw new Error('Missing trend chart');
  const tooltip = trend.locator('.recharts-tooltip-wrapper');
  for (const [index, month, amount] of [[0, 'Apr 2025', '₹75'], [1, 'May 2025', 'No spending recorded'], [2, 'Jun 2025', '₹0']] as const) {
    await page.mouse.move(box.x + 85 + (box.width - 95) * (index + 0.5) / 3, box.y + 80);
    await expect(tooltip).toContainText(month);
    await expect(tooltip).toContainText(amount);
    await expect(tooltip).not.toContainText('-₹0');
  }
});

test('international refunds reduce billed spending and retain their original currency', async ({ page }) => {
  await page.goto('/credit-cards');
  await page.evaluate(() => {
    const transactions = [850, 1700].map((amount, index) => ({
      id: 'abroad-' + index, date: '2025-06-10', description: index ? 'Return' : 'Purchase',
      category: 'shopping', sourceType: 'credit_card', amount, isInternational: true,
      type: index ? 'credit' : 'debit', transactionSubType: index ? 'refund' : 'purchase',
      localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      originalCurrency: { code: 'USD', symbol: '$', name: 'US Dollar' }, originalAmount: index ? 20 : 10,
    }));
    localStorage.setItem('transaction-storage', JSON.stringify({
      state: { transactions, bankSummaries: [], selectedIds: [] }, version: 4,
    }));
  });
  await page.reload();
  await page.getByRole('tab', { name: 'Spending', exact: true }).click();
  const panel = page.locator('[data-slot="card"]').filter({ has: page.getByText('Spending Breakdown', { exact: true }) });
  await panel.getByRole('combobox', { name: 'Group by' }).click();
  await page.getByRole('option', { name: 'Domestic / International' }).click();
  await expect(panel).toContainText('Refunds exceeded purchases');
  await panel.getByRole('button', { name: 'Table', exact: true }).click();
  const usd = panel.getByRole('row').filter({ has: page.getByRole('rowheader', { name: /^USD/ }) });
  await expect(usd).toContainText('-₹850');
  await expect(usd).toContainText('-$10');
  await expect(panel.getByLabel('Analysis reconciliation')).toContainText('Net card spending-₹850');
});
