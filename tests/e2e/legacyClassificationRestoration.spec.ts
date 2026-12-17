import { test, expect } from '@playwright/test';
import { setupTestContext } from './helpers/e2eHelpers';
import { getTransactionsFromStorage } from '../utils/storageHelpers';

const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
test('an older record without an account source explains why classification cannot be saved', async ({ page, context }) => {
  await setupTestContext(context);
  await context.addInitScript(currency => {
    localStorage.setItem('transaction-storage', JSON.stringify({ version: 1, state: { transactions: [{
      id: 'missing-source', description: 'Old bill', date: '2025-11-10', type: 'debit', amount: 400,
      category: 'bills', transactionSubType: 'bill_payment', localCurrency: currency,
    }] } }));
  }, INR);
  await page.goto('/transactions?classification=needed');
  await page.getByRole('button', { name: 'Review flags for Old bill' }).click();
  const details = page.getByRole('dialog', { name: 'Review details' });
  await expect(details).toContainText('no recorded bank or card source');
  await expect(details).not.toContainText('select the correct subtype');
  await expect(details.getByRole('button', { name: 'Dismiss' })).toHaveCount(0);
});

test('Dashboard links only to unclassified saved rows and clears the notice after the last correction', async ({ page, context }) => {
  await setupTestContext(context);
  const rows = [
    { description: 'Instalment', type: 'debit', sourceType: 'credit_card', transactionSubType: 'emi', category: 'other',
      cardIssuer: 'Example Bank', cardLastFour: '1234', reviewReasons: ['date_unchecked'] },
    { description: 'Market refund', type: 'credit', sourceType: 'bank', transactionSubType: 'purchase', category: 'groceries' },
    { description: 'Date only', type: 'debit', sourceType: 'bank', transactionSubType: 'purchase', category: 'other',
      reviewReasons: ['date_unchecked'] },
  ].map((row, i) => ({ ...row, id: 'notice-' + i, amount: 500 + i, date: '2025-11-10T00:00:00.000Z',
    localCurrency: INR, isInternational: false, reviewReasons: row.reviewReasons ?? [] }));
  await context.addInitScript(transactions => {
    if (!localStorage.getItem('transaction-storage')) {
      localStorage.setItem('transaction-storage', JSON.stringify({ version: 4, state: { transactions, bankSummaries: [] } }));
    }
  }, rows);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const notice = page.getByRole('region', { name: /saved transactions? need/ });
  await expect(notice).toContainText('2 saved transactions need classification');
  await expect(notice).toContainText('excluded from spending and income');
  expect(await notice.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1280, height: 900 });
  const view = notice.getByRole('link', { name: 'View transactions' });
  await view.click();
  const chip = page.getByRole('button', { name: 'Needs classification (2)' });
  await expect(chip).toBeVisible();
  await expect(page.getByText('3 need review', { exact: true })).toBeVisible();
  await expect(page.getByText('Date only', { exact: true })).toHaveCount(0);
  await page.reload();
  await expect(chip).toBeVisible();
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(page.getByText('Date only', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText('Date only', { exact: true })).toBeVisible();
  await page.goto('/');
  await view.click();
  for (const [name, impact, subtype, category] of [
    ['Instalment', 'excluded from spending', 'purchase', 'shopping'],
    ['Market refund', 'counts as money received', 'refund', 'groceries'],
  ]) {
    await page.getByRole('button', { name: 'Review flags for ' + name }).click();
    const details = page.getByRole('dialog', { name: 'Review details' });
    await expect(details).toContainText('Classification needed');
    await expect(details).toContainText(impact);
    await expect(details).not.toContainText('older saved classification');
    await expect(details.getByRole('button', { name: 'Dismiss' })).toHaveCount(0);
    if (name === 'Instalment') await expect(details).toContainText('Date could not be verified');
    await details.getByRole('button', { name: 'Edit transaction' }).click();
    await page.locator('#edit-subtype').selectOption(subtype);
    await page.locator('#edit-category').selectOption(category);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    if (name === 'Instalment') {
      await expect(page.getByRole('button', { name: 'Needs classification (1)' })).toBeVisible();
      await expect(page.getByText('Instalment', { exact: true })).toHaveCount(0);
      await page.goto('/');
      await expect(notice).toContainText('1 saved transaction needs classification');
      await view.click();
    }
  }
  await expect(page.getByRole('button', { name: /Needs classification/ })).toHaveCount(0);
  await expect(page.getByText('Date only', { exact: true })).toBeVisible();
  await page.goto('/');
  await expect(page.getByText(/3 transactions •/)).toBeVisible();
  await expect(notice).toHaveCount(0);
});
const conflicts = [
  { id: 'instalment', description: 'Card instalment', sourceType: 'credit_card', type: 'debit',
    transactionSubType: 'emi', category: 'other', amount: 500, cardIssuer: 'Example Bank', cardLastFour: '1234',
    correction: { subtype: 'purchase', category: 'shopping' } },
  { id: 'receipt', description: 'Grocery refund', sourceType: 'bank', type: 'credit',
    transactionSubType: 'purchase', category: 'groceries', amount: 502,
    correction: { subtype: 'refund', category: 'groceries' } },
];

for (const { correction, ...row } of conflicts) {
  test(`requires correction for ${row.description} and retains the confirmed classification after reload`, async ({ page, context }) => {
    await setupTestContext(context);
    await context.addInitScript(saved => {
      if (localStorage.getItem('transaction-storage')) return;
      localStorage.setItem('transaction-storage', JSON.stringify({ version: 3, state: { transactions: [saved], bankSummaries: [] } }));
    }, { ...row, date: '2025-11-10T00:00:00.000Z', localCurrency: INR, isInternational: false, reviewReasons: [] });
    await page.goto('/transactions');
    const flag = page.getByRole('button', { name: 'Review flags for ' + row.description, exact: true });
    await expect(flag).toBeVisible();
    await page.reload();
    await flag.click();
    await expect(page.getByRole('button', { name: 'Dismiss', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Edit transaction', exact: true }).click();
    await expect(page.locator('#edit-subtype')).toHaveValue('');
    const save = page.getByRole('button', { name: 'Save', exact: true });
    await expect(save).toBeDisabled();
    await page.locator('#edit-subtype').selectOption(correction.subtype);
    await page.locator('#edit-category').selectOption(correction.category);
    await save.click();
    await expect(flag).toHaveCount(0);
    await page.reload();
    await page.getByRole('button', { name: 'Edit ' + row.description, exact: true }).click();
    await expect(page.locator('#edit-subtype')).toHaveValue(correction.subtype);
    await expect(page.locator('#edit-category')).toHaveValue(correction.category);
    expect(await getTransactionsFromStorage(page)).toMatchObject([{
      id: row.id, amount: row.amount, sourceType: row.sourceType, type: row.type,
      transactionSubType: correction.subtype, category: correction.category, reviewReasons: [], categorizedBy: 'manual',
      legacyClassification: { subtype: row.transactionSubType, category: row.category, unresolved: false },
    }]);
  });
}

const oldRows = [
  { id: 'old-income', description: 'Synthetic employer credit', transactionSubType: 'deposit', category: 'income', amount: 10000 },
  { id: 'old-interest', description: 'Synthetic quarterly credit', transactionSubType: 'interest', category: '', amount: 200 },
  { id: 'old-unknown', description: 'Synthetic unidentified credit', transactionSubType: 'deposit', category: 'other', amount: 700 },
].map(row => ({ ...row, date: '2025-11-10T00:00:00.000Z', type: 'credit', sourceType: 'bank',
  localCurrency: INR, isInternational: false, reviewReasons: [], sourceFileHash: 'original-hash', sourceLine: 8 }));

for (const version of [1, 3, 4]) {
  test(`version ${version} restores legacy meanings consistently; unresolved receipts survive reload and explicit correction`, async ({ page, context }) => {
    await setupTestContext(context);
    await context.addInitScript(({ rows, version }) => {
      if (localStorage.getItem('b02-seeded')) return;
      localStorage.setItem('transaction-storage', JSON.stringify({ state: { transactions: rows, bankSummaries: [] }, version }));
      localStorage.setItem('b02-seeded', 'true');
    }, { rows: oldRows, version });
    await page.goto('/transactions');
    await page.getByRole('button', { name: 'Edit Synthetic employer credit', exact: true }).click();
    await expect(page.locator('#edit-subtype')).toHaveValue('income');
    await expect(page.locator('#edit-category')).toHaveValue('income');
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Edit Synthetic quarterly credit', exact: true }).click();
    await expect(page.locator('#edit-category')).toHaveValue('interest');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Review flags for Synthetic unidentified credit', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Dismiss', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Edit transaction', exact: true }).click();
    await expect(page.locator('#edit-subtype')).toHaveValue('');
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.reload();
    await page.getByRole('button', { name: 'Edit Synthetic unidentified credit', exact: true }).click();
    await expect(page.locator('#edit-subtype')).toHaveValue('');
    await page.locator('#edit-subtype').selectOption('income');
    await page.locator('#edit-category').selectOption('income');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.reload();
    const stored = await getTransactionsFromStorage(page);
    const income = stored.find(row => row.id === 'old-income');
    const interest = stored.find(row => row.id === 'old-interest');
    const corrected = stored.find(row => row.id === 'old-unknown');
    expect(income).toMatchObject({ transactionSubType: 'income', category: 'income', amount: 10000 });
    expect(interest).toMatchObject({ transactionSubType: 'interest', category: 'interest', amount: 200 });
    expect(corrected).toMatchObject({ amount: 700, transactionSubType: 'income', category: 'income',
      sourceFileHash: 'original-hash', sourceLine: 8, categorizedBy: 'manual', reviewReasons: [],
      legacyClassification: { subtype: 'deposit', category: 'other', unresolved: false } });
    expect(stored).toHaveLength(3);
    await expect(page.getByRole('button', { name: 'Review flags for Synthetic unidentified credit', exact: true })).toHaveCount(0);
  });
}
