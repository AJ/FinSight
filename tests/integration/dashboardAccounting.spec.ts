import { test, expect, type Page } from '@playwright/test';
import { setupTestContext } from '../e2e/helpers/e2eHelpers';
import { bankRow, cardRow, seedLedger } from '../e2e/helpers/uiFixtures';

test.describe('bank trend plotted range', () => {
  test.use({ timezoneId: 'Asia/Kolkata' });
  test.beforeEach(async ({ context }) => { await setupTestContext(context); });

  test('monthly caption follows the capped bank periods rather than card or full-history dates', async ({ page, context }) => {
    await seedLedger(context, [
      bankRow({ id: 'old-bank', date: '2024-01-15', amount: 100 }),
      bankRow({ id: 'latest-bank', date: '2025-06-15', amount: 200 }),
      cardRow({ id: 'newer-card', date: '2026-01-15', amount: 300 }),
    ]);
    await page.goto('/');
    const chart = page.locator('[data-slot="card"]').filter({ has: page.getByText('Monthly Bank Cash Flow', { exact: true }) });
    await expect(chart.getByText('Jul 2024 – Jun 2025', { exact: true })).toBeVisible();
    await expect(chart.locator('canvas')).toBeVisible();
    await expect(chart).not.toContainText('Latest 12 months');
    await page.reload();
    await expect(chart.getByText('Jul 2024 – Jun 2025', { exact: true })).toBeVisible();
  });

  test('weekly caption shows the plotted week dates and fits a narrow screen', async ({ page, context }) => {
    await page.setViewportSize({ width: 420, height: 900 });
    await seedLedger(context, [
      bankRow({ id: 'week-start', date: '2025-12-31', amount: 100 }),
      bankRow({ id: 'week-end', date: '2026-01-02', amount: 200 }),
    ]);
    await page.goto('/');
    const chart = page.locator('[data-slot="card"]').filter({ has: page.getByText('Weekly Bank Cash Flow', { exact: true }) });
    await expect(chart.getByText('29 Dec 2025 – 4 Jan 2026', { exact: true })).toBeVisible();
    await expect(chart.locator('canvas')).toBeVisible();
    expect(await chart.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  });
});

async function expectBankFlow(page: Page, amounts: Record<'Net Cash Flow' | 'Inflow' | 'Outflow' | 'Investments' | 'Debt Payments', string>) {
  for (const [label, amount] of Object.entries(amounts)) {
    const widget = page.getByText(label, { exact: true }).locator('..').locator('..');
    await expect(widget.locator(label === 'Net Cash Flow' ? 'span.text-3xl' : ':scope > span')).toHaveText(amount);
  }
}

test.describe('Dashboard bank-flow source isolation', () => {
  test.beforeEach(async ({ context }) => {
    await setupTestContext(context);
  });

  test('legacy bank/card payment pair retains one bank cash outflow after restoration', async ({ context, page }) => {
    await context.addInitScript(() => {
      const bankPayment = {
        id: 'legacy-bank-payment', date: '2025-06-01', description: 'Card bill payment',
        amount: 800, type: 'debit', transactionSubType: 'debt_payment', sourceType: 'bank',
        category: 'cc_bill_payment', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      };
      localStorage.setItem('transaction-storage', JSON.stringify({
        state: { transactions: [bankPayment, { ...bankPayment, id: 'legacy-card-payment', type: 'credit', sourceType: 'credit_card' }] },
        version: 4,
      }));
    });
    await page.goto('/');
    const widget = (label: string) => page.getByText(label, { exact: true }).locator('..').locator('..');
    await expect(widget('Net Cash Flow').locator('span.text-3xl')).toHaveText('-₹800');
    await expect(widget('Debt Payments').locator(':scope > span')).toHaveText('₹800');
    await expect(widget('Inflow').locator(':scope > span')).toHaveText('₹0');
    await expect(widget('Outflow').locator(':scope > span')).toHaveText('₹800');
    // Navigating to Transactions must retain both sides of the payment.
    await page.goto('/transactions');
    await expect(page.getByText('Card bill payment', { exact: true })).toHaveCount(2);
  });

  for (const includeBank of [false, true]) {
    test(includeBank ? 'mixed data uses only bank receipts and payments for bank flow' : 'card-only data cannot manufacture bank cash flow', async ({ context, page }) => {
      const cardRows = [
        ['purchase', 'debit', 500], ['refund', 'credit', 100],
        // Reproduce a card bill credit saved with the wrong income subtype.
        ['income', 'credit', 800], ['rewards', 'credit', 20],
        ['interest', 'credit', 5], ['adjustment', 'credit', 10],
        ['investment', 'debit', 400], ['investment', 'credit', 450],
        ['debt', 'credit', 800],
      ] as const;
      const transactions = cardRows.map(([transactionSubType, type, amount], index) => ({
        id: `card-${index}`, date: '2025-06-01', description: `Card ${transactionSubType}`,
        amount: Number(amount), type, transactionSubType, sourceType: 'credit_card', category: 'shopping',
        localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      }));
      if (includeBank) {
        transactions.push(
          { ...transactions[0], id: 'bank-income', description: 'Salary', sourceType: 'bank', transactionSubType: 'income', type: 'credit', amount: 1000 },
          { ...transactions[0], id: 'bank-purchase', description: 'Bank purchase', sourceType: 'bank', transactionSubType: 'purchase', type: 'debit', amount: 200 },
        );
      }
      await context.addInitScript(rows => {
        window.localStorage.setItem('transaction-storage', JSON.stringify({ state: { transactions: rows }, version: 4 }));
      }, transactions);
      await page.goto('/');

      if (includeBank) {
        await expectBankFlow(page, { 'Net Cash Flow': '₹800', Inflow: '₹1,000', Outflow: '₹200', Investments: '₹0', 'Debt Payments': '₹0' });
        await expect(page.getByRole('button', { name: 'Import bank statement' })).toHaveCount(0);
      } else {
        await expect(page.getByRole('region', { name: 'Bank cash flow' })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Import bank statement' })).toBeVisible();
        for (const label of ['Net Cash Flow', 'Inflow', 'Outflow', 'Investments', 'Debt Payments', 'Weekly Bank Cash Flow', 'Monthly Bank Cash Flow']) {
          await expect(page.getByText(label, { exact: true })).toHaveCount(0);
        }
        await expect(page.getByText(/^Saved ₹/)).toHaveCount(0);
        await expect(page.getByText('Spending by Category', { exact: true })).toBeVisible();
      }
      // Computing analytics must not remove stored rows, even when they contribute no bank flow.
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('transaction-storage')!).state.transactions.length)).toBe(transactions.length);
    });
  }
});

/**
 * Integration tests for the dashboard accounting redesign.
 *
 * These tests seed transactions directly into localStorage and verify
 * the hero cards render correct values — exercising the full pipeline:
 *   localStorage → Zustand hydration → Transaction.fromJSON → routing → aggregation → UI
 *
 * No categorization is invoked. Routing, persisted subtype migration, aggregation,
 * and rendering use real production code; onboarding/settings are initialized by the helper.
 *
 * Bank-flow amounts and rates are checked separately. A rate alone cannot establish
 * correct routing: different inflow/outflow assignments can produce the same percentage.
 */

test.describe('Dashboard Accounting — SubType Routing', () => {
  test.beforeEach(async ({ context }) => {
    await setupTestContext(context);
  });

  test('income credit routes to inflow', async ({ context, page }) => {
    await context.addInitScript(() => {
      window.localStorage.setItem('transaction-storage', JSON.stringify({
        state: {
          transactions: [
            { id: 't1', date: '2025-06-01', description: 'Salary', amount: 100000, type: 'credit', category: 'income', merchant: 'Employer', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank' },
          ],
        },
        version: 1,
      }));
    });

    await page.goto('/');
    await expect(page.getByText('Inflow', { exact: true })).toBeVisible({ timeout: 10000 });
    // Inflow=100k, Outflow=0, Net=100k → Rate=100.0%
    await expect(page.getByText(/100\.0%\s*net\s*cash\s*rate/i)).toBeVisible({ timeout: 5000 });
  });

  test('expense debit with purchase subType routes to outflow', async ({ context, page }) => {
    await context.addInitScript(() => {
      window.localStorage.setItem('transaction-storage', JSON.stringify({
        state: {
          transactions: [
            { id: 't1', date: '2025-06-01', description: 'Salary', amount: 100000, type: 'credit', category: 'income', merchant: 'Employer', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank' },
            { id: 't2', date: '2025-06-05', description: 'Shopping', amount: 50000, type: 'debit', category: 'shopping', merchant: 'Amazon', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank', transactionSubType: 'purchase' },
          ],
        },
        version: 1,
      }));
    });

    await page.goto('/');
    // exact: the CategoryPieChart caption ("...net Outflow") also substring-matches 'OUTFLOW'.
    await expect(page.getByText('Outflow', { exact: true })).toBeVisible({ timeout: 10000 });
    // Inflow=100k, Outflow=50k → Net=50k, Rate=50.0%
    await expect(page.getByText(/50\.0%\s*net\s*cash\s*rate/i)).toBeVisible({ timeout: 5000 });
  });

  test('bank cashback increases inflow without reducing outflow', async ({ context, page }) => {
    await context.addInitScript(() => {
      window.localStorage.setItem('transaction-storage', JSON.stringify({
        state: {
          transactions: [
            { id: 't1', date: '2025-06-01', description: 'Salary', amount: 100000, type: 'credit', category: 'income', merchant: 'Employer', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank' },
            { id: 't2', date: '2025-06-05', description: 'Shopping', amount: 10000, type: 'debit', category: 'shopping', merchant: 'Amazon', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank', transactionSubType: 'purchase' },
            { id: 't3', date: '2025-06-06', description: 'Cashback', amount: 3000, type: 'credit', category: 'shopping', merchant: 'Amazon', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank', transactionSubType: 'cashback' },
          ],
        },
        version: 1,
      }));
    });

    await page.goto('/');
    await expect(page.getByText('Inflow', { exact: true })).toBeVisible({ timeout: 10000 });
    // Salary 100,000 + cashback 3,000 = inflow 103,000; purchase outflow stays 10,000.
    // NCF = 93,000; rate = 93,000 / 103,000 = 90.3%.
    await expectBankFlow(page, { 'Net Cash Flow': '₹93,000', Inflow: '₹1,03,000', Outflow: '₹10,000', Investments: '₹0', 'Debt Payments': '₹0' });
    await expect(page.getByText(/90\.3%\s*net\s*cash\s*rate/i)).toBeVisible({ timeout: 5000 });
  });

  test('bank investment is shown separately from the displayed consumption outflow', async ({ context, page }) => {
    await context.addInitScript(() => {
      window.localStorage.setItem('transaction-storage', JSON.stringify({
        state: {
          transactions: [
            { id: 't1', date: '2025-06-01', description: 'Salary', amount: 100000, type: 'credit', category: 'income', merchant: 'Employer', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank' },
            { id: 't2', date: '2025-06-05', description: 'SIP Investment', amount: 15000, type: 'debit', category: 'investment', merchant: 'HDFC MF', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank', transactionSubType: 'investment' },
          ],
        },
        version: 1,
      }));
    });

    await page.goto('/');
    await expect(page.getByText('INVESTMENTS')).toBeVisible({ timeout: 10000 });
    // Investments are included in full Outflow and must not be deducted a second time.
    await expectBankFlow(page, { 'Net Cash Flow': '₹85,000', Inflow: '₹1,00,000', Outflow: '₹15,000', Investments: '₹15,000', 'Debt Payments': '₹0' });
    await expect(page.getByText(/85\.0%\s*net\s*cash\s*rate/i)).toBeVisible({ timeout: 5000 });
  });

  test('bank debt payment is shown separately and deducted from NCF once', async ({ context, page }) => {
    await context.addInitScript(() => {
      window.localStorage.setItem('transaction-storage', JSON.stringify({
        state: {
          transactions: [
            { id: 't1', date: '2025-06-01', description: 'Salary', amount: 100000, type: 'credit', category: 'income', merchant: 'Employer', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank' },
            { id: 't2', date: '2025-06-05', description: 'CC Bill Payment', amount: 30000, type: 'debit', category: 'cc_bill_payment', merchant: 'HDFC', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank', transactionSubType: 'debt' },
          ],
        },
        version: 1,
      }));
    });

    await page.goto('/');
    await expect(page.getByText('DEBT PAYMENTS')).toBeVisible({ timeout: 10000 });
    // Debt Payments are included in full Outflow and must not be deducted a second time.
    await expectBankFlow(page, { 'Net Cash Flow': '₹70,000', Inflow: '₹1,00,000', Outflow: '₹30,000', Investments: '₹0', 'Debt Payments': '₹30,000' });
    await expect(page.getByText(/70\.0%\s*net\s*cash\s*rate/i)).toBeVisible({ timeout: 5000 });
  });

  test('bank card-bill payment and purchases occupy distinct displayed buckets', async ({ context, page }) => {
    await context.addInitScript(() => {
      window.localStorage.setItem('transaction-storage', JSON.stringify({
        state: {
          transactions: [
            { id: 't1', date: '2025-06-01', description: 'Salary', amount: 100000, type: 'credit', category: 'income', merchant: 'Employer', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank' },
            { id: 't2', date: '2025-06-05', description: 'Shopping', amount: 20000, type: 'debit', category: 'shopping', merchant: 'Amazon', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank', transactionSubType: 'purchase' },
            { id: 't3', date: '2025-06-06', description: 'HDFC CC Payment', amount: 30000, type: 'debit', category: 'cc_bill_payment', merchant: 'HDFC', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank', transactionSubType: 'debt' },
          ],
        },
        version: 1,
      }));
    });

    await page.goto('/');
    await expect(page.getByText('DEBT PAYMENTS')).toBeVisible({ timeout: 10000 });
    // Full Outflow 50,000 already includes Debt Payments 30,000.
    await expectBankFlow(page, { 'Net Cash Flow': '₹50,000', Inflow: '₹1,00,000', Outflow: '₹50,000', Investments: '₹0', 'Debt Payments': '₹30,000' });
    await expect(page.getByText(/50\.0%\s*net\s*cash\s*rate/i)).toBeVisible({ timeout: 5000 });
  });

  test('card bill-payment credit contributes no bank flow', async ({ context, page }) => {
    await context.addInitScript(() => {
      window.localStorage.setItem('transaction-storage', JSON.stringify({
        state: {
          transactions: [
            { id: 't1', date: '2025-06-01', description: 'Salary', amount: 100000, type: 'credit', category: 'income', merchant: 'Employer', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank' },
            // CC statement credit — paying the CC bill (shows as credit on CC statement)
            // Legacy bill_payment normalizes to debt; the card credit contributes no bank flow.
            { id: 't2', date: '2025-06-05', description: 'Payment Received', amount: 30000, type: 'credit', category: 'cc_bill_payment', merchant: 'HDFC', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'credit_card', transactionSubType: 'bill_payment' },
          ],
        },
        version: 1,
      }));
    });

    await page.goto('/');
    await expect(page.getByText('Inflow', { exact: true })).toBeVisible({ timeout: 10000 });
    // Card payments are excluded from bank flow, not discarded from stored card activity.
    await expectBankFlow(page, { 'Net Cash Flow': '₹1,00,000', Inflow: '₹1,00,000', Outflow: '₹0', Investments: '₹0', 'Debt Payments': '₹0' });
    await expect(page.getByText(/100\.0%\s*net\s*cash\s*rate/i)).toBeVisible({ timeout: 5000 });
  });

  test('bank refund increases inflow without reducing outflow', async ({ context, page }) => {
    await context.addInitScript(() => {
      window.localStorage.setItem('transaction-storage', JSON.stringify({
        state: {
          transactions: [
            { id: 't1', date: '2025-06-01', description: 'Salary', amount: 100000, type: 'credit', category: 'income', merchant: 'Employer', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank' },
            { id: 't2', date: '2025-06-05', description: 'Shopping', amount: 10000, type: 'debit', category: 'shopping', merchant: 'Amazon', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank', transactionSubType: 'purchase' },
            { id: 't3', date: '2025-06-06', description: 'Refund', amount: 4000, type: 'credit', category: 'shopping', merchant: 'Amazon', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank', transactionSubType: 'refund' },
          ],
        },
        version: 1,
      }));
    });

    await page.goto('/');
    // exact: the CategoryPieChart caption ("...net Outflow") also substring-matches 'OUTFLOW'.
    await expect(page.getByText('Outflow', { exact: true })).toBeVisible({ timeout: 10000 });
    // Salary 100,000 + refund 4,000 = inflow 104,000; purchase outflow stays 10,000.
    // NCF = 94,000; rate = 94,000 / 104,000 = 90.4%.
    await expectBankFlow(page, { 'Net Cash Flow': '₹94,000', Inflow: '₹1,04,000', Outflow: '₹10,000', Investments: '₹0', 'Debt Payments': '₹0' });
    await expect(page.getByText(/90\.4%\s*net\s*cash\s*rate/i)).toBeVisible({ timeout: 5000 });
  });

  test('full formula: all buckets populated simultaneously', async ({ context, page }) => {
    await context.addInitScript(() => {
      window.localStorage.setItem('transaction-storage', JSON.stringify({
        state: {
          transactions: [
            // Income
            { id: 't1', date: '2025-06-01', description: 'Salary', amount: 120000, type: 'credit', category: 'income', merchant: 'Employer', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank' },
            // Expense
            { id: 't2', date: '2025-06-05', description: 'Shopping', amount: 72000, type: 'debit', category: 'shopping', merchant: 'Amazon', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank', transactionSubType: 'purchase' },
            // Bank cashback is an inflow receipt, not an outflow offset.
            { id: 't3', date: '2025-06-06', description: 'Cashback', amount: 3000, type: 'credit', category: 'shopping', merchant: 'Amazon', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank', transactionSubType: 'cashback' },
            // Investment
            { id: 't4', date: '2025-06-07', description: 'SIP', amount: 15000, type: 'debit', category: 'investment', merchant: 'HDFC MF', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank', transactionSubType: 'investment' },
            // Debt payment
            { id: 't5', date: '2025-06-08', description: 'Loan EMI', amount: 5000, type: 'debit', category: 'loans', merchant: 'HDFC', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank', transactionSubType: 'debt' },
          ],
        },
        version: 1,
      }));
    });

    await page.goto('/');
    await expect(page.getByText('Net Cash Flow', { exact: true })).toBeVisible({ timeout: 10000 });

    // All 5 hero card labels visible
    await expect(page.getByText('Inflow', { exact: true })).toBeVisible();
    await expect(page.getByText('Outflow', { exact: true })).toBeVisible();
    await expect(page.getByText('Investments', { exact: true })).toBeVisible();
    await expect(page.getByText('Debt Payments', { exact: true })).toBeVisible();

    // Inflow 123,000; full Outflow 92,000 includes Investments 15,000 and Debt Payments 5,000.
    // NCF = 123,000 - 72,000 - 15,000 - 5,000 = 31,000; rate = 31,000 / 123,000 = 25.2%.
    await expectBankFlow(page, { 'Net Cash Flow': '₹31,000', Inflow: '₹1,23,000', Outflow: '₹92,000', Investments: '₹15,000', 'Debt Payments': '₹5,000' });
    await expect(page.getByText(/25\.2%\s*net\s*cash\s*rate/i)).toBeVisible({ timeout: 5000 });
  });

  test('negative net cash flow when spending exceeds income', async ({ context, page }) => {
    await context.addInitScript(() => {
      window.localStorage.setItem('transaction-storage', JSON.stringify({
        state: {
          transactions: [
            { id: 't1', date: '2025-06-01', description: 'Salary', amount: 50000, type: 'credit', category: 'income', merchant: 'Employer', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank' },
            { id: 't2', date: '2025-06-05', description: 'Shopping', amount: 60000, type: 'debit', category: 'shopping', merchant: 'Amazon', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'bank', transactionSubType: 'purchase' },
          ],
        },
        version: 1,
      }));
    });

    await page.goto('/');
    await expect(page.getByText('Net Cash Flow', { exact: true })).toBeVisible({ timeout: 10000 });
    // Inflow=50k, Outflow=60k, Net=-10k, Rate=-20.0%
    await expect(page.getByText(/-20\.0%\s*net\s*cash\s*rate/i)).toBeVisible({ timeout: 5000 });
  });
});
