import { test, expect } from '@playwright/test';
import { bankRow, cardRow, seedLedger, seedReview } from './helpers/uiFixtures';
import { getTransactionsFromStorage, getLocalStorage } from '../utils/storageHelpers';
import { TransactionType, CategorizedBy } from '@/types';
import { setupTestContext } from './helpers/e2eHelpers';
import { AnomalyType } from '@/models/AnomalyType';
import { Transaction } from '@/models/Transaction';
import { verifyStatement } from '@/lib/verification/verificationEngine';
import '@/lib/categorization/categories';

test.beforeEach(async ({ context }) => { await setupTestContext(context); });

test('international charge details can be added, reloaded and cleared without changing the billed charge', async ({ page, context }) => {
  const row = cardRow({ description: 'EDITOR TEST SHOP', amount: 2693.29 });
  await seedLedger(context, [row]);
  await page.goto('/transactions');
  const edit = page.getByRole('button', { name: 'Edit EDITOR TEST SHOP', exact: true });
  await edit.click();
  const dialog = page.getByRole('dialog', { name: 'Edit Transaction' });
  const checkbox = dialog.getByRole('checkbox', { name: 'International transaction', exact: true });
  const currency = dialog.getByRole('combobox', { name: 'Original currency' });
  const amount = dialog.getByRole('textbox', { name: 'Original amount' });
  const save = dialog.getByRole('button', { name: 'Save', exact: true });
  await expect(checkbox).not.toBeChecked();
  await expect(currency).toHaveCount(0);
  await checkbox.check();
  await expect(amount).toHaveValue('');
  await expect(save).toBeDisabled();
  await amount.fill('31.08');
  await expect(save).toBeDisabled();
  await expect(dialog.getByRole('alert')).toHaveText('Select the original currency.');
  await currency.selectOption('USD');
  await amount.fill('-1');
  await expect(dialog.getByRole('alert')).toHaveText('Enter a valid non-negative original amount.');
  await expect(save).toBeDisabled();
  await amount.fill('EUR 31.08');
  await expect(amount).toHaveAccessibleDescription('Enter the original amount in USD or change the original currency.');
  await expect(save).toBeDisabled();
  await amount.fill('US$31.08');
  await expect(save).toBeEnabled();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await save.click();
  await page.reload();
  await edit.click();
  await expect(checkbox).toBeChecked();
  await expect(amount).toHaveValue('31.08');
  await expect(currency).toHaveValue('USD');
  let [saved] = await getTransactionsFromStorage(page);
  expect(saved).toMatchObject({ isInternational: true, originalAmount: 31.08, originalCurrency: { code: 'USD' },
    amount: row.amount, localCurrency: row.localCurrency });
  await expect(currency.locator('option')).toHaveCount(50);
  await amount.fill('EUR 31.08');
  await dialog.getByLabel('Billed amount').fill('INR 2500');
  await expect(save).toBeDisabled();
  await currency.selectOption('EUR');
  await expect(save).toBeEnabled();
  await currency.selectOption('VND');
  await expect(save).toBeDisabled();
  await amount.fill('₫750000');
  await expect(save).toBeEnabled();
  await dialog.getByLabel('Billed amount').fill('2693.29');
  await checkbox.uncheck();
  await expect(amount).toHaveCount(0);
  await save.click();
  [saved] = await getTransactionsFromStorage(page);
  expect(saved).toMatchObject({ isInternational: false, amount: row.amount, localCurrency: row.localCurrency });
  expect(saved).not.toHaveProperty('originalCurrency');
  expect(saved).not.toHaveProperty('originalAmount');
});

test('Review keeps invalid billed input visible and saves only the corrected value', async ({ page, context }) => {
  await seedReview(context, [bankRow({ amount: 120, description: 'Review amount', reviewReasons: ['low_confidence'] })]);
  await page.goto('/review');
  await page.getByRole('button', { name: 'Review flags for Review amount' }).click();
  await page.getByRole('button', { name: 'Edit transaction', exact: true }).click();
  const amount = page.getByLabel('Billed amount', { exact: true });
  const save = page.getByRole('button', { name: 'Save', exact: true });
  const stagedAmount = () => page.evaluate(() => JSON.parse(sessionStorage.getItem('review-session-v1')!).transactions[0].amount);
  for (const value of ['-5', '', '12.34.56']) {
    await amount.fill(value);
    await expect(amount).toHaveValue(value);
    await expect(amount).toHaveAccessibleDescription('Enter a valid non-negative amount.');
    await expect(save).toBeDisabled();
    expect(await stagedAmount()).toBe(120);
  }
  await amount.fill('USD 5.25');
  await expect(amount).toHaveAccessibleDescription('Enter the billed amount in INR.');
  await expect(save).toBeDisabled();
  expect(await stagedAmount()).toBe(120);
  await amount.fill('₹5.25');
  await expect(amount).toHaveAttribute('aria-invalid', 'false');
  await save.click();
  await expect.poll(stagedAmount).toBe(5.25);
  await page.reload();
  await expect(page.locator('tbody tr')).toContainText('₹5.25');
  expect(await page.evaluate(() => localStorage.getItem('transaction-storage'))).toBeNull();
});

test('flagged rows can be filtered, dismissed, restored and imported without touching saved rows early', async ({ page, context }) => {
  const uncertain = bankRow({ id: 'date-uncertain', description: 'AMBIGUOUS DATE MERCHANT', date: '2025-04-07T00:00:00.000Z',
    sourceDateText: '04/07/2025', reviewReasons: ['date_interpretation_uncertain', 'fingerprint_collision'] });
  const clear = bankRow({ id: 'date-clear', description: 'CLEAR DATE MERCHANT', sourceDateText: '10 November 2025' });
  await seedReview(context, [uncertain, clear]);
  await page.goto('/review');
  await expect(page.getByRole('button', { name: 'Confirm & Import' })).toBeEnabled();
  await page.getByRole('button', { name: 'Verification Warnings', exact: true }).click();
  await page.getByRole('button', { name: 'Show flagged transactions' }).click();
  await expect(page.getByText('CLEAR DATE MERCHANT', { exact: true })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Hide notice' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Review flags for AMBIGUOUS DATE MERCHANT', exact: true }).click();
  const details = page.getByRole('dialog', { name: 'Review details', exact: true });
  await expect(details.getByText('04/07/2025', { exact: true })).toBeVisible();
  await expect(details.getByText('Inconclusive', { exact: true })).toBeVisible();
  await expect(details.getByText('Possible duplicate', { exact: true })).toBeVisible();
  await details.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(details.getByRole('button', { name: 'Restore', exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('transaction-storage'))).toBeNull();
  let staged = await page.evaluate(() => JSON.parse(sessionStorage.getItem('review-session-v1') || '{}'));
  expect(staged.transactions[0].reviewReasons).toEqual([]);
  expect(staged.transactions[0].dismissedReviewReasons).toEqual(['date_interpretation_uncertain', 'fingerprint_collision']);
  await details.getByRole('button', { name: 'Restore', exact: true }).click();
  await page.keyboard.press('Escape');
  await page.reload();
  staged = await page.evaluate(() => JSON.parse(sessionStorage.getItem('review-session-v1') || '{}'));
  expect(staged.transactions[0].reviewReasons).toContain('date_interpretation_uncertain');
  await page.getByRole('button', { name: 'Verification Warnings', exact: true }).click();
  await page.getByRole('button', { name: 'Show flagged transactions', exact: true }).click();
  await expect(page.getByText('CLEAR DATE MERCHANT', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Confirm & Import' }).click();
  await expect.poll(async () => (await getTransactionsFromStorage(page)).length).toBe(2);
  await page.goto('/transactions');
  await page.getByRole('button', { name: 'Review flags for AMBIGUOUS DATE MERCHANT', exact: true }).click();
  await page.getByRole('dialog', { name: 'Review details', exact: true }).getByRole('button', { name: 'Dismiss', exact: true }).click();
  await page.keyboard.press('Escape');
  await page.reload();
  const saved = (await getTransactionsFromStorage(page)).find(row => row.id === 'date-uncertain');
  expect(saved?.sourceDateText).toBe('04/07/2025');
  expect(saved?.dismissedReviewReasons).toContain('date_interpretation_uncertain');
  expect(saved?.date).toBe(uncertain.date);
});

test('verification panel lists top reasons, expands all and filters every active flag', async ({ page, context }) => {
  const dateRow = cardRow({ description: 'DATE REVIEW', reviewReasons: ['date_interpretation_uncertain', 'low_confidence', 'fingerprint_collision'], sourceDateText: '04/07/2025' });
  const snapshot = verifyStatement('', [Transaction.fromJSON(dateRow)], { kind: 'credit_card' });
  await seedReview(context, [dateRow,
    cardRow({ id: 'other-review', description: 'OTHER REVIEW', reviewReasons: ['source_line_missing', 'subtype_inferred'] }),
    cardRow({ id: 'clean-row', description: 'CLEAN ROW' })], false,
    { statementType: 'credit_card', verificationReport: {
      ...snapshot, reconciliation: { passed: true },
      ccAggregate: { statementTotals: { passed: true, computedTotalDue: 200, statementTotalDue: 200 },
        transactionSums: { passed: false, totalDebits: 200, totalCredits: 0, totalFees: 0, statementDebits: 300, statementPayments: 0 } },
    } });
  await page.goto('/review');
  const panel = page.getByRole('region', { name: 'Statement verification', exact: true });
  await panel.getByRole('button', { name: 'Verification Failed', exact: true }).click();
  await expect(panel.getByText('Date interpretation uncertain', { exact: true })).toBeVisible();
  expect(await panel.locator('[data-verification-section]').evaluateAll(sections => sections.map(section => section.getAttribute('data-verification-section'))))
    .toEqual(['transactions', 'review', 'balance']);
  await expect(panel.getByText('Flagged Transactions', { exact: true })).toBeVisible();
  await expect(panel.getByText('2', { exact: true })).toBeVisible();
  await expect(panel.getByText('1 of these transactions requires correction before import.', { exact: true })).toBeVisible();
  await expect(panel.getByText('A calculated total does not match the statement. Review the discrepancy above.', { exact: true })).toHaveCount(0);
  await expect(panel.getByText('Date check', { exact: true })).toHaveCount(0);
  await expect(panel.getByText('Source line not reported', { exact: true })).toHaveCount(0);
  await panel.getByRole('button', { name: 'Show all reasons (5)' }).click();
  await expect(panel.getByText('Source line not reported', { exact: true })).toBeVisible();
  await expect(panel.getByText('Possible duplicate', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Show fewer' }).click();
  await expect(panel.getByText('Possible duplicate', { exact: true })).toHaveCount(0);
  await panel.getByRole('button', { name: 'Show flagged transactions' }).click();
  await expect(page.getByText('OTHER REVIEW', { exact: true })).toBeVisible();
  await expect(page.getByText('DATE REVIEW', { exact: true })).toBeVisible();
  await expect(page.getByText('CLEAN ROW', { exact: true })).toHaveCount(0);
  await panel.getByRole('button', { name: 'Show all transactions', exact: true }).click();
  await expect(page.getByText('CLEAN ROW', { exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('verification-panel.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 540, height: 900 });
  await expect(panel.getByRole('button', { name: 'Show flagged transactions', exact: true })).toBeVisible();
  expect(await panel.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await expect(panel.getByRole('button', { name: 'Hide notice', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Review flags for DATE REVIEW', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Review flags for DATE REVIEW', exact: true }).click();
  const details = page.getByRole('dialog', { name: 'Review details', exact: true });
  await details.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(panel.getByRole('button', { name: 'Verification Failed', exact: true })).toBeVisible();
  await expect(panel.getByText('Date interpretation uncertain', { exact: true })).toHaveCount(0);
  await expect(panel.getByText('Date check', { exact: true })).toHaveCount(0);
  await expect(panel.getByText('Source line not reported', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Show flagged transactions' }).click();
  await expect(page.getByText('DATE REVIEW', { exact: true })).toHaveCount(0);
  await expect(page.getByText('OTHER REVIEW', { exact: true })).toBeVisible();
});

test('an actual Review date edit clears only date uncertainty and hard issues prevent group dismissal', async ({ page, context }) => {
  await seedReview(context, [bankRow({ id: 'date-edit', description: 'DATE EDIT MERCHANT', sourceDateText: '10/11/2025',
    reviewReasons: ['date_interpretation_uncertain', 'source_line_missing'] }),
  bankRow({ id: 'date-hard', description: 'DATE HARD MERCHANT', reviewReasons: ['date_interpretation_uncertain', 'subtype_inferred'] })]);
  await page.goto('/review');
  await expect(page.getByRole('button', { name: 'Confirm & Import' })).toBeDisabled();
  await page.getByRole('button', { name: 'Review flags for DATE HARD MERCHANT', exact: true }).click();
  const details = page.getByRole('dialog', { name: 'Review details', exact: true });
  await expect(details.getByRole('button', { name: 'Dismiss', exact: true })).toHaveCount(0);
  await expect(details.getByRole('button', { name: 'Edit transaction', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(details).toBeHidden();
  await page.getByRole('button', { name: 'Review flags for DATE EDIT MERCHANT', exact: true }).click();
  await details.getByRole('button', { name: 'Edit transaction', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await page.locator('#edit-date').fill('2025-11-11');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(async () => {
    const staged = await page.evaluate(() => JSON.parse(sessionStorage.getItem('review-session-v1') || '{}'));
    return staged.transactions[0].reviewReasons;
  }).toEqual(['source_line_missing']);
  await page.reload();
  await page.getByRole('button', { name: 'Review flags for DATE EDIT MERCHANT', exact: true }).click();
  await expect(details.getByText('Date interpretation uncertain', { exact: true })).toHaveCount(0);
  await expect(details.getByText('Source line not reported', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('transaction-storage'))).toBeNull();
});

test('correcting a refund direction clears the stale Review duplicate flag across reload', async ({ page, context }) => {
  const debit = cardRow({ id: 'purchase-peer', description: 'REFUND TEST SHOP', amount: 500, category: 'shopping' });
  const refund = { ...debit, id: 'refund-edit', reviewReasons: ['fingerprint_collision' as const] };
  await seedReview(context, [debit, refund], false, { statementType: 'credit_card' });
  await page.goto('/review');
  const flag = page.getByRole('button', { name: 'Review flags for REFUND TEST SHOP', exact: true });
  await flag.click();
  const details = page.getByRole('dialog', { name: 'Review details', exact: true });
  await expect(details.getByText('Possible duplicate', { exact: true })).toBeVisible();
  await details.getByRole('button', { name: 'Edit transaction', exact: true }).click();
  await page.locator('#edit-type').selectOption('credit');
  await page.locator('#edit-subtype').selectOption('refund');
  await page.locator('#edit-category').selectOption('shopping');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(flag).toHaveCount(0);
  await page.reload();
  await expect(page.locator('tbody tr')).toHaveCount(2);
  await expect(flag).toHaveCount(0);
});

test('Review requires a description before saving a staged correction', async ({ context, page }) => {
  const original = bankRow({ id: 'review-description', description: 'Review original narration', reviewReasons: ['low_confidence'] });
  await seedReview(context, [original]);
  await page.goto('/review');
  await page.getByRole('button', { name: 'Review flags for Review original narration', exact: true }).click();
  await page.getByRole('dialog', { name: 'Review details', exact: true })
    .getByRole('button', { name: 'Edit transaction', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit Transaction', exact: true });
  const descriptionField = dialog.getByLabel('Description', { exact: true });
  const save = dialog.getByRole('button', { name: 'Save', exact: true });

  for (const description of ['', '   ']) {
    await descriptionField.fill(description);
    await expect(dialog.getByText('Enter a transaction description.', { exact: true })).toBeVisible();
    await expect(save).toBeDisabled();
    const staged = await page.evaluate(() => JSON.parse(sessionStorage.getItem('review-session-v1') || '{}'));
    expect(staged.transactions[0].description).toBe(original.description);
  }

  await descriptionField.fill('Review corrected narration');
  await expect(save).toBeEnabled();
  await save.click();
  await expect(dialog).toHaveCount(0);
  await page.reload();
  const staged = await page.evaluate(() => JSON.parse(sessionStorage.getItem('review-session-v1') || '{}'));
  expect(staged.transactions[0]).toMatchObject({ id: original.id, description: 'Review corrected narration', amount: original.amount });
  expect(await page.evaluate(() => localStorage.getItem('transaction-storage'))).toBeNull();
});

test('saved required description blocks empty edits and persists only the corrected narration', async ({ context, page }) => {
  const original = bankRow({ description: 'Saved original narration' });
  await seedLedger(context, [original]);
  await page.goto('/transactions');
  await page.getByRole('button', { name: 'Edit Saved original narration', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit Transaction', exact: true });
  for (const description of ['', '   ']) {
    await dialog.getByLabel('Description', { exact: true }).fill(description);
    await expect(dialog.getByText('Enter a transaction description.', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    expect((await getTransactionsFromStorage(page))[0].description).toBe(original.description);
  }
  await dialog.getByLabel('Description', { exact: true }).fill('Saved corrected narration');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await page.reload();
  expect((await getTransactionsFromStorage(page))[0]).toMatchObject({ id: original.id,
    description: 'Saved corrected narration', amount: original.amount, type: original.type });
});

test('saved card refund becomes a bill payment with stable identity, metadata and reload persistence', async ({ page, context }) => {
  await seedLedger(context, [cardRow({ id: 'payment', description: 'Synthetic card payment', amount: 1000,
    type: TransactionType.Credit, transactionSubType: 'refund', category: 'other', sourceFileHash: 'source-hash',
    sourceLine: 8, originalText: 'ORIGINAL PAYMENT', categoryConfidence: 0.4, reviewReasons: ['low_confidence'] })]);
  await page.goto('/transactions');
  await page.getByRole('button', { name: 'Edit Synthetic card payment', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await page.locator('#edit-subtype').selectOption('debt');
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await page.locator('#edit-category').selectOption('cc_bill_payment');
  await expect(page.getByText('Card bill payment received.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  const rows = await getTransactionsFromStorage(page);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ id: 'payment', type: 'credit', amount: 1000, transactionSubType: 'debt',
    category: 'cc_bill_payment', sourceFileHash: 'source-hash', sourceLine: 8, originalText: 'ORIGINAL PAYMENT',
    categorizedBy: 'manual', reviewReasons: ['low_confidence'] });
  expect(rows[0]).not.toHaveProperty('categoryConfidence');
  expect(await getLocalStorage(page, 'merchant-rule-storage')).toMatchObject({ state: { rules: [
    { activeCategoryId: 'cc_bill_payment', totalConfirmations: 1 },
  ] } });
  await page.reload();
  await page.getByRole('button', { name: 'Edit Synthetic card payment', exact: true }).click();
  await expect(page.locator('#edit-subtype')).toHaveValue('debt');
  await expect(page.locator('#edit-category')).toHaveValue('cc_bill_payment');
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
});

test('type changes require new selections; invalid amounts and Cancel cannot modify saved rows or rules', async ({ page, context }) => {
  await seedLedger(context, [bankRow({ description: 'First saved row' }), bankRow({ id: 'second', description: 'Second saved row' })]);
  await page.goto('/transactions');
  const rulesBefore = await getLocalStorage(page, 'merchant-rule-storage', { allowMissing: true });
  await page.getByRole('button', { name: 'Edit First saved row', exact: true }).click();
  await page.locator('#edit-type').selectOption('credit');
  await expect(page.locator('#edit-subtype')).toHaveValue('');
  await expect(page.locator('#edit-category')).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await page.locator('#edit-subtype').selectOption('income');
  await page.locator('#edit-category').selectOption('income');
  await page.locator('#edit-amount').fill('12.3.4');
  await expect(page.locator('#edit-amount')).toHaveValue('12.3.4');
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect((await getTransactionsFromStorage(page))[0]).toMatchObject({ type: 'debit', amount: 2000, category: 'groceries' });
  await page.getByRole('button', { name: 'Edit Second saved row', exact: true }).click();
  await expect(page.locator('#edit-type')).toHaveValue('debit');
  await expect(page.locator('#edit-amount')).toHaveValue('2000');
  const rules = await getLocalStorage(page, 'merchant-rule-storage', { allowMissing: true });
  expect(rules).toEqual(rulesBefore);
});

test('matching flag controls stay aligned; reminders dismiss, undo and restore without editing', async ({ page, context }) => {
  await seedLedger(context, [bankRow({ description: 'Reviewed source row', reviewReasons: ['source_line_missing'],
    isAnomaly: true, anomalyTypes: [AnomalyType.HighAmount], anomalyDismissed: false, verificationConfidence: 0.7 }),
    bankRow({ id: 'long-category', description: 'Long category row', category: 'education', amount: 599 }),
    bankRow({ id: 'no-flags', description: 'No flags row', category: 'dining', amount: 233 })]);
  await page.goto('/transactions');
  const rulesBefore = await getLocalStorage(page, 'merchant-rule-storage', { allowMissing: true });
  const review = page.getByRole('button', { name: 'Review flags for Reviewed source row', exact: true });
  const anomaly = page.getByRole('button', { name: 'Anomaly flags for Reviewed source row', exact: true });
  await expect(review).toBeVisible();
  const rb = await review.boundingBox(), ab = await anomaly.boundingBox();
  expect(rb).not.toBeNull(); expect(ab).not.toBeNull();
  if (!rb || !ab) throw new Error('Flag controls have no layout');
  expect(Math.abs((rb.x + rb.width / 2) - (ab.x + ab.width / 2))).toBeLessThan(1);
  expect(rb.y).toBeGreaterThanOrEqual(ab.y + ab.height);
  expect(rb.height).toBe(ab.height);
  const edits = await page.getByRole('button', { name: /^Edit / }).all();
  const centers = await Promise.all(edits.map(async edit => {
    const box = await edit.boundingBox();
    if (!box) throw new Error('Edit control has no layout');
    return box.x + box.width / 2;
  }));
  expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(1);
  await page.screenshot({ path: 'output/playwright/saved-transaction-editing-flags-table.png', animations: 'disabled' });
  await anomaly.click();
  await expect(page.getByText('Unusually high amount', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Restore', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  expect((await getTransactionsFromStorage(page))[0].anomalyDismissed).toBe(false);
  await anomaly.click();
  await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await page.keyboard.press('Escape');
  await review.click();
  await expect(page.getByRole('dialog', { name: 'Review details', exact: true })).toHaveCSS('opacity', '1');
  await page.screenshot({ path: 'output/playwright/saved-transaction-editing-review-popover.png', animations: 'disabled' });
  await expect(page.getByRole('dialog', { name: 'Review details', exact: true }).getByRole('button')).toHaveCount(2);
  await expect(page.getByRole('button', { name: 'Edit transaction', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(page.getByRole('button', { name: /Needs Review/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Edit Reviewed source row', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Edit Transaction' });
  await expect(editor.getByRole('checkbox')).toHaveCount(1);
  await expect(editor.getByRole('checkbox', { name: 'International transaction', exact: true })).not.toBeChecked();
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  const stored = (await getTransactionsFromStorage(page)).find(row => row.id === 'bank-purchase');
  expect(stored).toMatchObject({ reviewReasons: [], dismissedReviewReasons: ['source_line_missing'],
    anomalyDismissed: true, verificationConfidence: 0.7, amount: 2000, category: 'groceries' });
  expect(stored).not.toHaveProperty('sourceLine');
  expect(await getLocalStorage(page, 'merchant-rule-storage', { allowMissing: true })).toEqual(rulesBefore);
  await page.reload();
  await review.click();
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Needs Review (1)', exact: true })).toBeVisible();
  expect((await getTransactionsFromStorage(page))[0].anomalyDismissed).toBe(true);
  expect((await getTransactionsFromStorage(page))[0].reviewReasons).toEqual(['source_line_missing']);
});

test('a denied browser-storage write retains the draft and restores the original visible row', async ({ page, context }) => {
  await seedLedger(context, [bankRow({ description: 'Original saved row' })]);
  await page.goto('/transactions');
  const rulesBefore = await getLocalStorage(page, 'merchant-rule-storage', { allowMissing: true });
  await page.getByRole('button', { name: 'Edit Original saved row', exact: true }).click();
  await page.locator('#edit-desc').fill('Unsaved correction');
  await page.locator('#edit-category').selectOption('shopping');
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key === 'transaction-storage') throw new DOMException('Synthetic quota boundary', 'QuotaExceededError');
      return original.call(this, key, value);
    };
  });
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.locator('#edit-desc')).toHaveValue('Unsaved correction');
  await expect(page.getByRole('alert').filter({ hasText: 'previous values were restored' })).toBeVisible();
  expect((await getTransactionsFromStorage(page))[0].description).toBe('Original saved row');
  expect((await getTransactionsFromStorage(page))[0].category).toBe('groceries');
  expect(await getLocalStorage(page, 'merchant-rule-storage', { allowMissing: true })).toEqual(rulesBefore);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Edit Original saved row', exact: true })).toBeVisible();
});

test('valid direction and classification changes persist together; no-op Save stays disabled', async ({ page, context }) => {
  await seedLedger(context, [bankRow({ description: 'Direction correction' })]);
  await page.goto('/transactions');
  await page.getByRole('button', { name: 'Edit Direction correction', exact: true }).click();
  await page.locator('#edit-type').selectOption('credit');
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await page.locator('#edit-subtype').selectOption('income');
  await page.locator('#edit-category').selectOption('income');
  await page.screenshot({ path: 'output/playwright/saved-transaction-editing-saved-editor.png' });
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  expect((await getTransactionsFromStorage(page))[0]).toMatchObject({ type: 'credit', transactionSubType: 'income', category: 'income', categorizedBy: 'manual' });
  await page.reload();
  await page.getByRole('button', { name: 'Edit Direction correction', exact: true }).click();
  await expect(page.locator('#edit-type')).toHaveValue('credit');
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
});

test('a merchant-rule storage failure reports the saved transaction accurately and preserves old rules', async ({ page, context }) => {
  await seedLedger(context, [bankRow({ description: 'Rule write failure' })]);
  await page.goto('/transactions');
  const rulesBefore = await getLocalStorage(page, 'merchant-rule-storage', { allowMissing: true });
  await page.getByRole('button', { name: 'Edit Rule write failure', exact: true }).click();
  await page.locator('#edit-category').selectOption('shopping');
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key === 'merchant-rule-storage') throw new DOMException('Synthetic rule quota boundary', 'QuotaExceededError');
      return original.call(this, key, value);
    };
  });
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(page.getByText(/merchant rule could not be saved or restored/)).toBeVisible();
  expect((await getTransactionsFromStorage(page))[0]).toMatchObject({ category: 'shopping', categorizedBy: 'manual' });
  expect(await getLocalStorage(page, 'merchant-rule-storage', { allowMissing: true })).toEqual(rulesBefore);
});

test('amount-only edits retain paise and classification provenance, clearing only stale verification confidence', async ({ page, context }) => {
  await seedLedger(context, [bankRow({ description: 'Amount correction', categorizedBy: CategorizedBy.AI })]);
  await page.goto('/transactions');
  await page.getByRole('button', { name: 'Edit Amount correction', exact: true }).click();
  await page.locator('#edit-amount').fill('85.25');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const stored = (await getTransactionsFromStorage(page))[0];
  expect(stored).toMatchObject({ amount: 85.25, categorizedBy: 'ai', categoryConfidence: 1 });
  expect(stored).not.toHaveProperty('verificationConfidence');
  await page.reload();
  await page.getByRole('button', { name: 'Edit Amount correction', exact: true }).click();
  await expect(page.locator('#edit-amount')).toHaveValue('85.25');
});

test('a hard review problem offers correction and cannot be dismissed', async ({ page, context }) => {
  await seedLedger(context, [bankRow({ description: 'Hard review issue', category: 'fees', reviewReasons: ['invalid_subtype_category'] })]);
  await page.goto('/transactions');
  await page.getByRole('button', { name: 'Review flags for Hard review issue', exact: true }).click();
  await expect(page.getByText('Category not valid for subtype', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /Dismiss/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Edit transaction', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Edit Transaction' });
  await expect(editor).toBeVisible();
  await expect(editor.getByRole('checkbox')).toHaveCount(1);
  await expect(editor.getByRole('checkbox', { name: 'International transaction', exact: true })).not.toBeChecked();
});

test('valid unconfirmed saved classification dismisses from the flag; empty Save cannot confirm it', async ({ page, context }) => {
  await seedLedger(context, [cardRow({ description: 'Saved classification with old flags', category: 'other',
    transactionSubType: 'purchase', reviewReasons: ['classification_unresolved', 'subtype_inferred'] })]);
  await page.goto('/transactions');
  await page.getByRole('button', { name: 'Review flags for Saved classification with old flags', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Dismiss', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Edit transaction', exact: true }).click();
  await expect(page.locator('#edit-subtype')).toHaveValue('purchase');
  await expect(page.locator('#edit-category')).toHaveValue('other');
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect((await getTransactionsFromStorage(page))[0].reviewReasons).toEqual(['classification_unresolved', 'subtype_inferred']);
  const before = (await getTransactionsFromStorage(page))[0];
  const rulesBefore = await getLocalStorage(page, 'merchant-rule-storage', { allowMissing: true });
  await page.getByRole('button', { name: 'Review flags for Saved classification with old flags', exact: true }).click();
  await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
  const after = (await getTransactionsFromStorage(page))[0];
  expect(after).toEqual({ ...before, reviewReasons: [], dismissedReviewReasons: before.reviewReasons });
  expect(await getLocalStorage(page, 'merchant-rule-storage', { allowMissing: true })).toEqual(rulesBefore);
  await page.reload();
  await page.getByRole('button', { name: 'Review flags for Saved classification with old flags', exact: true }).click();
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  expect((await getTransactionsFromStorage(page))[0].reviewReasons).toEqual(before.reviewReasons);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Edit Saved classification with old flags', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await page.locator('#edit-desc').fill('Saved classification changed');
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
  await page.locator('#edit-desc').fill('Saved classification with old flags');
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
});

test('incompatible saved category is shown as invalid rather than hidden or accepted', async ({ page, context }) => {
  await seedLedger(context, [cardRow({ description: 'Invalid saved category', transactionSubType: 'purchase', category: 'cc_bill_payment',
    reviewReasons: ['invalid_subtype_category'] })]);
  await page.goto('/transactions');
  await page.getByRole('button', { name: 'Edit Invalid saved category', exact: true }).click();
  await expect(page.locator('#edit-subtype')).toHaveValue('purchase');
  await expect(page.locator('#edit-category')).toHaveValue('cc_bill_payment');
  await expect(page.locator('#edit-category')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await page.locator('#edit-category').selectOption('other');
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.reload();
  await page.getByRole('button', { name: 'Edit Invalid saved category', exact: true }).click();
  await expect(page.locator('#edit-subtype')).toHaveValue('purchase');
  await expect(page.locator('#edit-category')).toHaveValue('other');
  expect(await getTransactionsFromStorage(page)).toMatchObject([{
    transactionSubType: 'purchase', category: 'other', categorizedBy: 'manual', reviewReasons: [],
    legacyClassification: { subtype: 'purchase', category: 'cc_bill_payment', unresolved: false },
  }]);
});

test('storage failure cannot silently dismiss either kind of flag', async ({ page, context }) => {
  await seedLedger(context, [bankRow({ description: 'Storage failure flags', reviewReasons: ['source_line_missing'],
    isAnomaly: true, anomalyTypes: [AnomalyType.HighAmount] })]);
  await page.goto('/transactions');
  await page.getByRole('button', { name: 'Review flags for Storage failure flags', exact: true }).click();
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key === 'transaction-storage') throw new DOMException('Synthetic quota boundary', 'QuotaExceededError');
      return original.call(this, key, value);
    };
  });
  await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'previous values were restored' })).toBeVisible();
  expect((await getTransactionsFromStorage(page))[0].reviewReasons).toEqual(['source_line_missing']);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Review details', exact: true })).toBeHidden();
  await page.getByRole('button', { name: 'Anomaly flags for Storage failure flags', exact: true }).click();
  const anomalyPopover = page.getByRole('dialog', { name: 'Anomaly details', exact: true });
  await anomalyPopover.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(anomalyPopover.getByRole('button', { name: 'Dismiss', exact: true })).toBeVisible();
  await expect(anomalyPopover.getByRole('button', { name: 'Restore', exact: true })).toHaveCount(0);
  expect((await getTransactionsFromStorage(page))[0].anomalyDismissed).not.toBe(true);
});
