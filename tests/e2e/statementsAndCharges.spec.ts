import { test, expect } from '@playwright/test';
import { setupTestContext } from './helpers/e2eHelpers';
import { cardRow, cardStatement, seedLedger } from './helpers/uiFixtures';
import { TransactionType } from '@/models/TransactionType';

test.describe('statement and charge navigation with a shared calendar period', () => {
  test('excludes adjacent months and preserves selection across tabs', async ({ page, context }) => {
    await setupTestContext(context);
    await page.clock.setFixedTime(new Date('2026-10-29T06:30:00Z'));
    await seedLedger(context, [6, 7, 8, 9, 10].map((month, index) => cardRow({
      id: `fee-${month}`, date: new Date(Date.UTC(2025, month, 1)).toISOString(),
      amount: [1000, 1, 2, 4, 2000][index], category: 'fees', transactionSubType: 'charge',
    })), [
      ...[6, 7, 8, 9, 10].map((month, index) => ({ ...cardStatement, id: `month-${month}`,
        cardLastFour: String(1000 + index), statementDate: new Date(Date.UTC(2025, month, 1)),
        interestCharged: [1000, 1, 2, 4, 2000][index], lateFee: month === 8 ? 5 : 0,
        isPaid: month === 7 })),
    ]);
    await page.goto('/credit-cards');
    await expect(page.getByRole('tab')).toHaveText(['Cards', 'Spending', 'AI Insights', 'Repayment Strategy', 'Rewards', 'Statements & Charges']);
    await expect(page.getByRole('tab', { name: 'Payment Behavior', exact: true })).toHaveCount(0);
    await page.getByRole('tab', { name: 'Statements & Charges', exact: true }).click();
    await expect(page.getByText('Health Score', { exact: true })).toHaveCount(1);
    await expect(page.getByText('Financial Health Score', { exact: true })).toHaveCount(0);
    await page.getByRole('combobox', { name: 'Ending month', exact: true }).click();
    await page.getByRole('option', { name: 'Oct 2025', exact: true }).click();
    const net = page.getByRole('status', { name: 'Net fee and charge transactions' });
    const history = page.locator('[data-slot="card"]').filter({ has: page.locator('[data-slot="card-title"]').filter({ hasText: /^Statement History/ }) });
    await expect(net).toHaveText('₹7');
    await expect(history).toContainText('1/5 Paid');
    await expect(history.getByText('All imported statements', { exact: true })).toBeVisible();
    await page.getByRole('combobox', { name: 'Period length', exact: true }).click();
    await expect(page.getByRole('option', { name: '12 months', exact: true })).toBeVisible();
    await expect(page.getByRole('option', { name: '24 months', exact: true })).toHaveCount(0);
    await page.getByRole('option', { name: '1 month', exact: true }).click();
    await expect(net).toHaveText('₹4');
    await expect(history).toContainText('1/5 Paid');
    await page.getByRole('tab', { name: 'Repayment Strategy', exact: true }).click();
    await expect(page.getByRole('combobox', { name: 'Period length', exact: true })).toHaveCount(0);
    await expect(page.getByText('Card Fees & Charges', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Statement History', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Repayment Planner', { exact: true })).toBeVisible();
    await page.getByRole('tab', { name: 'Cards', exact: true }).click();
    await expect(page.getByRole('combobox', { name: 'Period length', exact: true })).toContainText('1 month');
    await expect(page.getByRole('combobox', { name: 'Ending month', exact: true })).toContainText('Oct 2025');
    await page.getByRole('tab', { name: 'Statements & Charges', exact: true }).click();
    await expect(net).toHaveText('₹4');
    await expect(page.getByRole('combobox', { name: 'Payment history period' })).toHaveCount(0);
    const savedStatements = await page.evaluate(() => localStorage.getItem('credit-card-storage'));
    await page.getByRole('tab', { name: 'AI Insights', exact: true }).click();
    await expect(page.getByText('AI Spending Insights', { exact: true })).toBeVisible();
    await expect(page.getByText('Debt Health', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Average recorded bill', { exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem('credit-card-storage'))).toBe(savedStatements);
    await page.getByRole('tab', { name: 'Statements & Charges', exact: true }).click();
    await expect(net).toHaveText('₹4');
  });

  test('statement-only history supplies month controls, including a month with no evidence', async ({ page, context }) => {
    await setupTestContext(context);
    await page.clock.setFixedTime(new Date('2026-10-29T06:30:00Z'));
    await seedLedger(context, [], [
      { ...cardStatement, id: 'august', statementDate: new Date('2025-08-01T00:00:00Z'), interestCharged: 1 },
      { ...cardStatement, id: 'october', statementDate: new Date('2025-10-01T00:00:00Z'), interestCharged: 2 },
    ]);
    await page.goto('/credit-cards');
    await page.getByRole('tab', { name: 'Statements & Charges', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Card charges period' })).toBeVisible();
    const archive = page.locator('[data-slot="card"]').filter({ has: page.locator('[data-slot="card-title"]').filter({ hasText: /^Statement History/ }) });
    await expect(archive).toContainText('0/2 Paid');
    await page.getByRole('button', { name: 'Statement figures', exact: true }).click();
    await expect(page.getByRole('dialog').getByText('Interest', { exact: true })).toHaveCount(2);
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('combobox', { name: 'Period length', exact: true }).click();
    await page.getByRole('option', { name: '1 month', exact: true }).click();
    await page.getByRole('combobox', { name: 'Ending month', exact: true }).click();
    await page.getByRole('option', { name: 'Sep 2025', exact: true }).click();
    await expect(archive).toContainText('0/2 Paid');
    await page.getByRole('button', { name: 'Statement figures', exact: true }).click();
    await expect(page.getByRole('dialog').getByText('No statement figures in this period.', { exact: true })).toBeVisible();
  });
});

test.describe('recorded card fees and charges', () => {
  test('keeps monthly charge rows, taxes and statement figures separate and preserves saved data', async ({ page, context }) => {
    await setupTestContext(context);
    await page.clock.setFixedTime(new Date('2026-10-29T06:30:00Z'));
    const description = 'CONSOLIDATED FCY MARKUP FEE (Ref# VT251114)';
    await seedLedger(context, [
      cardRow({ id: 'oct-charge', date: '2025-10-14T00:00:00Z', description, amount: 1000, transactionSubType: 'charge', category: 'fees' }),
      cardRow({ id: 'nov-charge', date: '2025-11-14T00:00:00Z', description, amount: 200, transactionSubType: 'charge', category: 'fees' }),
      cardRow({ id: 'fee-credit', date: '2025-12-20T00:00:00Z', description: 'FEE CREDIT', amount: 500, type: TransactionType.Credit, transactionSubType: 'refund', category: 'fees' }),
      cardRow({ id: 'tax', date: '2025-11-14T00:00:00Z', description: 'IGST-VPS251114', amount: 36, transactionSubType: 'charge', category: 'taxes' }),
      cardRow({ id: 'purchase', date: '2025-12-01T00:00:00Z', description: 'ANNUAL FEE MERCHANT PURCHASE', amount: 9000 }),
    ], [{ ...cardStatement, statementDate: new Date('2025-12-22T00:00:00Z'), interestCharged: 500, lateFee: null }]);
    await page.goto('/credit-cards');
    const saved = await page.evaluate(() => ({ transactions: localStorage.getItem('transaction-storage'), statements: localStorage.getItem('credit-card-storage') }));
    await page.getByRole('tab', { name: 'Statements & Charges', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Card charges period' })).toBeVisible();
    const total = page.getByRole('status', { name: 'Net fee and charge transactions' });
    await expect(total).toHaveText('₹700');
    await page.getByRole('button', { name: 'View charges for HDFC ****1234' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('cell', { name: /CONSOLIDATED FCY MARKUP FEE/ })).toHaveCount(2);
    await expect(dialog.getByRole('cell', { name: /ANNUAL FEE MERCHANT PURCHASE/ })).toHaveCount(0);
    await expect(dialog.getByRole('cell', { name: '-₹500', exact: true })).toBeVisible();
    await dialog.getByText('Tax transactions (unlinked)', { exact: true }).click();
    await expect(dialog.getByRole('cell', { name: /IGST-VPS251114/ })).toBeVisible();
    await expect(dialog.getByText('GST on foreign-currency markup', { exact: true })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('button', { name: 'Statement figures', exact: true }).click();
    await expect(dialog.getByText('Separate from transaction totals; amounts may overlap.', { exact: true })).toBeVisible();
    await expect(dialog.getByText('Not recorded', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('combobox', { name: 'Period length', exact: true }).click();
    await page.getByRole('option', { name: '1 month', exact: true }).click();
    await expect(total).toHaveText('-₹500');
    await expect(page.getByRole('button', { name: 'View charges for HDFC ****1234' })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('tab', { name: 'Cards', exact: true })).toHaveAttribute('data-state', 'active');
    expect(await page.evaluate(() => ({ transactions: localStorage.getItem('transaction-storage'), statements: localStorage.getItem('credit-card-storage') }))).toEqual(saved);
    await page.getByRole('tab', { name: 'Statements & Charges', exact: true }).click();
    await expect(total).toHaveText('₹700');
  });

  test('transaction-only history supports zero-net fees and empty selected periods without unavailable card rows', async ({ page, context }) => {
    await setupTestContext(context);
    await page.clock.setFixedTime(new Date('2026-10-29T06:30:00Z'));
    await seedLedger(context, [
      cardRow({ id: 'fee', date: '2025-11-05T00:00:00Z', amount: 1000, transactionSubType: 'bank_charge', category: 'fees' }),
      cardRow({ id: 'credit', date: '2025-12-20T00:00:00Z', amount: 1000, type: TransactionType.Credit, transactionSubType: 'refund', category: 'fees' }),
      cardRow({ id: 'purchase', date: '2025-10-01T00:00:00Z', amount: 9000 }),
    ]);
    await page.goto('/credit-cards');
    await page.getByRole('tab', { name: 'Statements & Charges', exact: true }).click();
    await expect(page.getByRole('status', { name: 'Net fee and charge transactions' })).toHaveText('₹0');
    await expect(page.getByRole('button', { name: 'View charges for HDFC ****1234' })).toBeVisible();
    await expect(page.getByText('Fully reversed', { exact: true })).toHaveCount(0);
    await page.getByRole('combobox', { name: 'Period length', exact: true }).click();
    await page.getByRole('option', { name: '1 month', exact: true }).click();
    await page.getByRole('combobox', { name: 'Ending month', exact: true }).click();
    await page.getByRole('option', { name: 'Oct 2025', exact: true }).click();
    await expect(page.getByText('No transactions classified as fees or charges.', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /^View charges for/ })).toHaveCount(0);
    await page.getByRole('button', { name: 'Statement figures', exact: true }).click();
    await expect(page.getByRole('dialog').getByText('No statement figures in this period.', { exact: true })).toBeVisible();
  });
});

test('history retains the complete hyphenated issuer and card suffix', async ({ context, page }) => {
  await setupTestContext(context);
  await seedLedger(context, [cardRow()], [{ ...cardStatement, cardIssuer: 'The Co-operative Bank', cardLastFour: '1234' }]);
  await page.goto('/credit-cards');
  await page.getByRole('tab', { name: 'Statements & Charges', exact: true }).click();
  const history = page.locator('[data-slot="card"]').filter({ has: page.locator('[data-slot="card-title"]').filter({ hasText: 'Statement History' }) });
  const card = history.getByRole('button').filter({ hasText: 'The Co-operative Bank ****1234' });
  await expect(card).toBeVisible();
  await card.click();
  await expect(history).toContainText('₹10,000');
});

for (const width of [360, 390, 440, 1280]) {
  test(`statement payment actions stay inside the panel at ${width}px`, async ({ context, page }) => {
    await setupTestContext(context);
    await page.setViewportSize({ width, height: 860 });
    const card = { ...cardStatement, cardIssuer: 'The Co-operative Bank', totalDue: 123456.78,
      creditLimit: 200000, availableCredit: 76543.22, statementDate: new Date(2025, 10, 30, 12) };
    await seedLedger(context, [], [card, { ...card, id: 'older', statementDate: new Date(2025, 9, 31, 12),
      paymentDueDate: null, statementPeriod: { start: null, end: null }, totalDue: 10000 }]);
    await page.goto('/credit-cards');
    await page.getByRole('tab', { name: 'Statements & Charges' }).click();
    const group = page.getByRole('button', { name: /^The Co-operative Bank .*1234/ });
    await group.focus();
    await page.keyboard.press('Enter');
    const panel = group.locator('..');
    await expect(panel.getByText('Due date not available')).toBeVisible();
    const checkFit = async () => {
      const overflow = await panel.evaluate(el => {
        const bounds = el.getBoundingClientRect();
        return Math.max(el.scrollWidth - el.clientWidth, ...Array.from(el.querySelectorAll('button'), button => {
          const rect = button.getBoundingClientRect();
          return Math.max(rect.right - bounds.right, bounds.left - rect.left);
        }));
      });
      expect(overflow).toBeLessThanOrEqual(1);
      const offsets = await panel.locator('[data-slot="badge"]').filter({ hasText: /^(Unpaid|Paid)$/ })
        .evaluateAll(badges => badges.map(badge => {
          const status = badge.getBoundingClientRect();
          const action = badge.parentElement?.querySelector('button')?.getBoundingClientRect();
          if (!action) throw new Error('Missing payment action next to the status');
          return Math.abs(status.top + status.height / 2 - action.top - action.height / 2);
        }));
      expect(offsets).toHaveLength(2);
      expect(Math.max(...offsets)).toBeLessThanOrEqual(1);
    };
    await checkFit();
    await expect(group).toHaveAttribute('aria-expanded', 'true');
    const target = await group.getAttribute('aria-controls');
    expect(target).toBeTruthy();
    await expect(panel.locator('[id="' + target + '"]')).toBeVisible();
    const action = (label: string, date: string) => panel.getByRole('button', {
      name: `Mark as ${label} for The Co-operative Bank ****1234, Statement date: ${date}`, exact: true,
    });
    await action('Paid', '30 Nov 2025').click();
    await checkFit();
    await expect(group).toContainText('1/2 Paid');
    await expect(action('Paid', '31 Oct 2025')).toBeVisible();
    await action('Unpaid', '30 Nov 2025').click();
    await expect(group).toContainText('0/2 Paid');
    await group.focus();
    await page.keyboard.press('Space');
    await expect(group).toHaveAttribute('aria-expanded', 'false');
    await expect(action('Paid', '30 Nov 2025')).toBeHidden();
  });
}
