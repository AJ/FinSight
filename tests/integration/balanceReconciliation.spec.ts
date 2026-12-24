import { test, expect } from '@playwright/test';
import { setupTestContext } from '../e2e/helpers/e2eHelpers';
import { bankRow, cardRow, seedReview } from '../e2e/helpers/uiFixtures';
import { Transaction } from '@/models/Transaction';
import { verifyStatement } from '@/lib/verification/verificationEngine';
import '@/lib/categorization/categories';
import type { VerificationReport } from '@/lib/verification/verificationEngine';
const passed: VerificationReport = { verified: [], rejected: [], duplicates: [], overallConfidence: 100,
  reconciliation: { passed: true, computed: 100, fromStatement: 100 } };
test.beforeEach(async ({ context }) => { await setupTestContext(context); });
for (const scenario of ['passed', 'mismatch', 'unavailable', 'classification'] as const) {
  test(`verification ${scenario} has the correct visible status and icon`, async ({ context, page }) => {
    const report: VerificationReport = { ...passed,
      reconciliation: scenario === 'mismatch' ? { passed: false, computed: 90, fromStatement: 100, difference: 10 }
        : scenario === 'unavailable' ? { passed: false, computed: 100 } : passed.reconciliation,
    };
    const row = bankRow(scenario === 'classification' ? { reviewReasons: ['subtype_inferred'] } : {});
    await seedReview(context, [row], false, { verificationReport: report,
      ...(scenario === 'passed' ? { statementSummary: { statementDate: null, statementPeriodStart: null, statementPeriodEnd: null,
        closingBalanceDate: null, accountNumber: null, accountHolderName: null, bankName: null, accountType: null,
        openingBalance: 2100, closingBalance: 100 } } : {}) });
    await page.goto('/review');
    const title = scenario === 'passed' ? 'Verification Passed' : scenario === 'mismatch' ? 'Verification Failed' : 'Verification Warnings';
    const header = page.getByRole('button', { name: title, exact: true });
    await expect(header).toBeVisible();
    await header.click();
    await expect(page.getByText('Reconciliation', { exact: true })).toBeVisible();
    await expect(page.locator('tbody tr')).toContainText('Market purchase');
    if (scenario === 'mismatch') {
      await expect(page.getByText('₹90 from transactions vs ₹100 from summary')).toBeVisible();
      await expect(page.getByText('Difference of ₹10')).toBeVisible();
    }
    if (scenario === 'unavailable') await expect(page.getByText(/insufficient information/i)).toBeVisible();
    if (scenario === 'classification') await expect(page.getByText('1 of these transactions requires correction before import.')).toBeVisible();
    await expect(header.locator(scenario === 'passed' ? '.text-green-500' : scenario === 'mismatch' ? '.text-red-500' : '.text-amber-500')).toHaveCount(1);
    if (scenario !== 'passed') await expect(page.getByRole('button', { name: 'Verification Passed', exact: true })).toHaveCount(0);
    if (scenario === 'classification') await expect(page.getByRole('button', { name: 'Confirm & Import', exact: true })).toBeDisabled();
  });
}
for (const mismatch of [false, true]) {
  test('card totals distinguish unavailable activity from a balance failure, mismatch=' + mismatch, async ({ context, page }) => {
    const row = cardRow();
    const report = verifyStatement('2025-11-10 Market purchase 2000 DR', [Transaction.fromJSON(row)], {
      kind: 'credit_card', previousBalance: 0, totalDue: mismatch ? 1999.99 : 2000,
      purchasesAndCharges: 2000, currency: 'INR',
    });
    await seedReview(context, [row], false, { statementType: 'credit_card', verificationReport: report });
    await page.goto('/review');
    const panel = page.getByRole('region', { name: 'Statement verification' });
    await panel.getByRole('button', { name: mismatch ? 'Verification Failed' : 'Verification Warnings' }).click();
    await expect(panel.getByText('Balance Match').locator('..')).toContainText(mismatch ? 'Mismatch' : 'Matched');
    await expect(panel.getByText('Transaction Match').locator('..')).toContainText('Not verified');
    await expect(panel.getByText(/does not provide/)).toHaveCount(1);
    await expect(panel.getByText('Total Debits')).toBeVisible();
    if (mismatch) await expect(panel.getByText('Difference of ₹0.01')).toBeVisible();
    await expect(page.locator('tbody tr')).toContainText('Market purchase');
  });
}

const bank = { statementDate: null, statementPeriodStart: null, statementPeriodEnd: null,
  accountNumber: null, accountHolderName: null, bankName: null, accountType: null,
  openingBalance: 300, closingBalance: 100 };

for (const currency of [{ code: 'USD', name: 'US Dollar', symbol: '$' },
  { code: 'KWD', name: 'Kuwaiti Dinar', symbol: 'KD' }, { code: 'JPY', name: 'Japanese Yen', symbol: 'JPY' }]) {
  test(currency.code + ' comparison keeps statement precision with INR settings after recheck and reload', async ({ page, context }) => {
    const step = currency.code === 'JPY' ? 1 : currency.code === 'USD' ? 0.01 : 0.001;
    const row = bankRow({ amount: 200, localCurrency: currency });
    const statementSummary = { ...bank, closingBalance: 100 + step };
    const verificationReport = verifyStatement('2025-11-10 Market purchase 200 DR', [Transaction.fromJSON(row)],
      { kind: 'bank', currency: currency.code, openingBalance: 300, closingBalance: statementSummary.closingBalance });
    await seedReview(context, [row], false, { statementSummary, verificationReport, currency });
    await page.goto('/review');
    const panel = page.getByRole('region', { name: 'Statement verification' });
    for (const reload of [false, true]) {
      if (reload) {
        await panel.getByRole('button', { name: 'Recheck totals' }).click();
        await page.reload();
      }
      await panel.getByRole('button', { name: 'Verification Failed' }).click();
      await expect(panel).not.toContainText('₹');
      await expect(panel.getByText(/from transactions/)).toContainText(currency.code);
      const difference = panel.getByText(/Difference of/);
      await expect(difference).toContainText(currency.code);
      const digits = (await difference.innerText()).replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 1632)).replace(/\D/g, '');
      expect(digits).toBe(currency.code === 'JPY' ? '1' : currency.code === 'USD' ? '001' : '0001');
    }
  });
}

test('matching recovered transactions never imply complete extraction', async ({ context, page }) => {
  await seedReview(context, [bankRow({ amount: 200 })], true, { verificationReport: passed, statementSummary: bank });
  await page.goto('/review');
  for (const reload of [false, true]) {
    if (reload) {
      await page.getByRole('button', { name: 'Recheck totals' }).click();
      await page.reload();
    }
    await expect(page.getByText('Extraction incomplete', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Confirm & Import' })).toBeDisabled();
    await page.getByRole('button', { name: 'Verification Warnings' }).click();
    await expect(page.getByText('Matched', { exact: true })).toBeVisible();
    await expect(page.getByText(/only the recovered transactions/)).toBeVisible();
    await expect(page.getByText('Verification Passed')).toHaveCount(0);
  }
});

test('a negative closing balance and both checked and unchecked rows stay visible', async ({ context, page }) => {
  const rows = [bankRow({ amount: 400 }), bankRow({ id: 'second', amount: 20,
    description: 'Unconfirmed row', reviewReasons: ['low_confidence'] })];
  const report = verifyStatement('2025-11-10 Market purchase 400 DR', rows.map(row => Transaction.fromJSON(row)),
    { kind: 'bank', openingBalance: 300, closingBalance: 20 });
  expect(report.verified.map(r => r.id)).toEqual(['bank-purchase']);
  expect(report.rejected.map(r => r.id)).toEqual(['second']);
  await seedReview(context, rows, false, { verificationReport: report, statementSummary: { ...bank, closingBalance: 20 } });
  await page.goto('/review');
  await page.getByRole('button', { name: 'Verification Failed' }).click();
  await expect(page.getByText('-₹120 from transactions vs ₹20 from summary')).toBeVisible();
  await expect(page.getByText('Difference of ₹140')).toBeVisible();
  await expect(page.locator('tbody tr')).toHaveCount(2);
  await expect(page.getByText('Flagged Transactions', { exact: true }).locator('..')).toContainText('1');
  await page.getByRole('button', { name: 'Show flagged transactions' }).click();
  await page.locator('tbody tr').getByRole('button').last().click();
  await expect(page.getByText('No flagged transactions.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Show all transactions' }).click();
  await expect(page.locator('tbody tr')).toContainText('Market purchase');
});

test('the warning explains mixed currencies when both balances are known', async ({ context, page }) => {
  const usd = { code: 'USD', symbol: '$', name: 'US Dollar' };
  await seedReview(context, [bankRow({ amount: 100 }), bankRow({ id: 'dollars', amount: 100, localCurrency: usd })],
    false, { statementSummary: bank, verificationReport: passed });
  await page.goto('/review');
  await page.getByRole('button', { name: 'Verification Warnings' }).click();
  await expect(page.getByText(/different billed currencies/)).toBeVisible();
  await expect(page.getByText(/opening or closing balance/)).toHaveCount(0);
});

test('a known activity discrepancy survives a missing credit total without blocking import', async ({ page, context }) => {
  const row = cardRow({ amount: 200 });
  const report = verifyStatement('2025-11-10 Market purchase 200 DR', [Transaction.fromJSON(row)],
    { kind: 'credit_card', previousBalance: 0, totalDue: 200, purchasesAndCharges: 209, currency: 'INR' });
  await seedReview(context, [row], false, { statementType: 'credit_card', verificationReport: report });
  await page.goto('/review');
  await page.getByRole('button', { name: 'Verification Failed' }).click();
  await expect(page.getByText('Difference of ₹9')).toBeVisible();
  await expect(page.getByText('Balance Match').locator('..')).toContainText('Matched');
  await expect(page.getByRole('button', { name: 'Confirm & Import' })).toBeEnabled();
});
