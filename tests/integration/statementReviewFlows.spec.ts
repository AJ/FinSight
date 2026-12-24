import { test, expect } from '@playwright/test';
import { setupTestContext } from '../e2e/helpers/e2eHelpers';
import { bankRow, cardRow, seedReview } from '../e2e/helpers/uiFixtures';
import { getReviewSessionTransactions, getTransactionsFromStorage } from '../utils/storageHelpers';
import { Transaction } from '@/models/Transaction';
import { verifyStatement } from '@/lib/verification/verificationEngine';
import type { CCSummary } from '@/lib/parsers/extractSummary';
import { TransactionType } from '@/models/TransactionType';
import '@/lib/categorization/categories';

test.beforeEach(async ({ context }) => { await setupTestContext(context); });

test('Review requires complete original charge details and preserves the billed amount through import', async ({ context, page }) => {
  const original = cardRow({ description: 'International purchase', amount: 2693.29 });
  await seedReview(context, [original], false, { statementType: 'credit_card' });
  await page.goto('/review');

  const row = page.getByRole('row').filter({ hasText: original.description });
  await row.getByRole('button').first().click();
  const editor = page.getByRole('dialog', { name: 'Edit Transaction', exact: true });
  const save = editor.getByRole('button', { name: 'Save', exact: true });
  const amount = editor.getByLabel('Original amount', { exact: true });
  await editor.getByRole('checkbox', { name: 'International transaction' }).check();
  await editor.getByRole('combobox', { name: 'Original currency' }).selectOption('USD');
  await expect(save).toBeDisabled();
  expect((await getReviewSessionTransactions(page))[0]).toMatchObject({ isInternational: false, amount: original.amount });
  await amount.fill('31.08');
  await expect(save).toBeEnabled();
  await save.click();

  await expect(row.getByText('31.08 USD', { exact: true })).toBeVisible();
  await page.reload();
  await expect(row.getByText('31.08 USD', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Confirm & Import', exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await page.reload();

  const saved = await getTransactionsFromStorage(page);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({
    id: original.id,
    type: original.type,
    amount: original.amount,
    localCurrency: original.localCurrency,
    isInternational: true,
    originalAmount: 31.08,
    originalCurrency: { code: 'USD' },
  });
});

for (const source of ['bank', 'credit_card'] as const) {
  test(`${source} required description blocks empty edits and preserves a corrected narration through import and reload`, async ({ context, page }) => {
    const original = (source === 'bank' ? bankRow : cardRow)({ description: 'Original complete narration' });
    await seedReview(context, [original], false, { statementType: source });
    await page.goto('/review');
    await page.locator('tbody tr').first().getByRole('button').first().click();
    const dialog = page.getByRole('dialog', { name: 'Edit Transaction', exact: true });
    for (const description of ['', '   ']) {
      await dialog.getByLabel('Description', { exact: true }).fill(description);
      await expect(dialog.getByText('Enter a transaction description.', { exact: true })).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
      expect((await getReviewSessionTransactions(page))[0].description).toBe(original.description);
    }
    await dialog.getByLabel('Description', { exact: true }).fill('Corrected complete narration');
    await expect(dialog.getByText('Enter a transaction description.', { exact: true })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await page.reload();
    expect((await getReviewSessionTransactions(page))[0].description).toBe('Corrected complete narration');
    await page.getByRole('button', { name: 'Confirm & Import', exact: true }).click();
    await expect(page).toHaveURL(/\/$/);
    await page.reload();
    expect((await getTransactionsFromStorage(page))[0]).toMatchObject({
      id: original.id, description: 'Corrected complete narration', amount: original.amount, type: original.type,
    });
  });
}
for (const source of ['bank', 'credit_card'] as const) {
  for (const count of [0, 1]) {
    test(`reported ${source} omission with ${count} recovered rows blocks saving through edit and reload`, async ({ context, page }) => {
      const rows = count ? [(source === 'bank' ? bankRow : cardRow)({ description: 'Recovered purchase' })] : [];
      await seedReview(context, rows, false, { statementType: source, sourceMetadata: { extractionFailures: [
        { location: 'PDF source line 2', reason: 'Model reported a transaction it could not extract: amount unclear' },
      ] } });
      await page.goto('/review');
      await expect(page.getByText('Extraction incomplete', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Confirm & Import', exact: true })).toBeDisabled();
      if (count) {
        await page.locator('tbody tr').first().getByRole('button').first().click();
        await page.locator('#edit-desc').fill('Reviewed recovered purchase');
        await page.getByRole('button', { name: 'Save', exact: true }).click();
      }
      await page.reload();
      await expect(page.getByText('Extraction incomplete', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Confirm & Import', exact: true })).toBeDisabled();
      if (count) await expect(page.getByText('Reviewed recovered purchase', { exact: true })).toBeVisible();
      expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(page).toHaveURL(/\/$/);
      expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
    });
  }
}
const summary: CCSummary = { previousBalance: 57651.49, totalDue: 42750.34, purchasesAndCharges: 43172.99,
  paymentsReceived: 58074.14, interestCharged: null, lateFee: null, otherCharges: null,
  statementDate: null, paymentDueDate: null, cardLastFour: null, cardIssuer: null, cardHolder: null,
  minimumDue: null, creditLimit: null, availableCredit: null, statementPeriodStart: null, statementPeriodEnd: null, cashbackEarned: null, rewardPoints: null };
async function stageTotals(context: Parameters<typeof seedReview>[0]) {
  const rows = [cardRow({ id: 'purchase', description: 'Purchase', amount: 43172.99, reviewReasons: ['fingerprint_collision'] }),
    cardRow({ id: 'payment', description: 'Card payment', amount: 57651, type: TransactionType.Credit, transactionSubType: 'debt', category: 'cc_bill_payment' }),
    cardRow({ id: 'cashback', description: 'Cashback', amount: 423.14 })];
  const report = verifyStatement('', rows.map(row => Transaction.fromJSON(row)), { kind: 'credit_card', previousBalance: 57651.49, totalDue: 42750.34, purchasesAndCharges: 43172.99, paymentsReceived: 58074.14 });
  await seedReview(context, rows, false, { statementType: 'credit_card', statementSummary: summary, verificationReport: report,
    warnings: ['Extraction warning retained'] });
}
test('real cashback edit recalculates totals, preserves source warnings and survives reload without a model call', async ({ context, page }) => {
  await stageTotals(context);
  const calls: string[] = []; await page.route('**/v1/chat/completions', async route => { calls.push(route.request().url()); await route.abort(); });
  await page.goto('/review');
  await expect(page.getByRole('button', { name: 'Verification Failed', exact: true })).toBeVisible();
  await page.getByRole('row').filter({ hasText: 'Cashback' }).getByRole('button').first().click();
  await page.locator('#edit-type').selectOption('credit');
  await page.locator('#edit-subtype').selectOption('rewards');
  await page.locator('#edit-category').selectOption('cashback');
  await page.locator('#edit-desc').fill('Reviewed cashback');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Verification Warnings', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Verification Failed', exact: true })).toHaveCount(0);
  const recalculated = await page.evaluate(() => JSON.parse(sessionStorage.getItem('review-session-v1') || '{}').verificationReport);
  expect(recalculated.reconciliation.passed).toBe(true);
  expect(recalculated.ccAggregate.transactionSums.passed).toBe(true);
  const edited = await getReviewSessionTransactions(page);
  expect(edited.find(row => row.id === 'cashback')).toMatchObject({ description: 'Reviewed cashback', type: 'credit', transactionSubType: 'rewards', category: 'cashback', categorizedBy: 'manual' });
  expect(edited.find(row => row.id === 'purchase')?.reviewReasons).toContain('fingerprint_collision');
  await page.getByRole('button', { name: 'Recheck totals', exact: true }).click();
  await page.reload();
  await expect(page.getByText('Reviewed cashback', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Verification Warnings', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Verification Failed', exact: true })).toHaveCount(0);
  expect(await getReviewSessionTransactions(page)).toEqual(edited); expect(calls).toEqual([]);
  const warnings = await page.evaluate(() => JSON.parse(sessionStorage.getItem('review-session-v1') || '{}').warnings);
  expect(warnings).toContain('Extraction warning retained');
});
test('recheck and deletion use the real local calculation and retain unmatched credit totals', async ({ context, page }) => {
  await stageTotals(context); let calls = 0;
  await page.route('**/v1/chat/completions', async route => { calls++; await route.abort(); });
  await page.goto('/review');
  await page.getByRole('button', { name: 'Recheck totals', exact: true }).click();
  await page.getByRole('row').filter({ hasText: 'Cashback' }).getByRole('button').nth(1).click();
  await expect(page.locator('tbody tr')).toHaveCount(2);
  await page.reload();
  const report = await page.evaluate(() => JSON.parse(sessionStorage.getItem('review-session-v1') || '{}').verificationReport);
  expect(report.ccAggregate.transactionSums.totalCredits).toBe(57651);
  expect(report.ccAggregate.transactionSums.passed).toBe(false); expect(calls).toBe(0);
});
test('transaction mismatch is not described as a balance failure when the balance matches', async ({ context, page }) => {
  const rows = [cardRow({ id: 'debit', amount: 200 }), cardRow({ id: 'credit', amount: 200, type: TransactionType.Credit, category: 'cc_bill_payment', transactionSubType: 'debt' })];
  const totals = { ...summary, previousBalance: 0, totalDue: 0, purchasesAndCharges: 100, paymentsReceived: 100 };
  const report = verifyStatement('', rows.map(row => Transaction.fromJSON(row)), { kind: 'credit_card', previousBalance: 0, totalDue: 0, purchasesAndCharges: 100, paymentsReceived: 100 });
  await seedReview(context, rows, false, { statementType: 'credit_card', statementSummary: totals, verificationReport: report });
  await page.goto('/review');
  const verification = page.getByRole('region', { name: 'Statement verification' });
  await verification.getByRole('button', { name: 'Verification Failed', exact: true }).click();
  await expect(verification.getByText('Transaction Match', { exact: true }).locator('..')).toHaveText(/^Transaction Match\s*Mismatch$/);
  await expect(verification.getByText('Balance Match', { exact: true }).locator('..')).toHaveText(/^Balance Match\s*Matched$/);
  for (const label of ['Total Debits', 'Payments & Credits']) {
    const comparison = verification.getByText(label, { exact: true }).locator('..');
    await expect(comparison.getByText('₹200 from transactions vs ₹100 from summary', { exact: true })).toBeVisible();
  }
});
