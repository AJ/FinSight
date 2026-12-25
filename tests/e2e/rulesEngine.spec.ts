import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { cardRow, cardStatement } from './helpers/uiFixtures';
import { setupTestContext, uploadFile, waitForUploadCompletion } from './helpers/e2eHelpers';
import { getReviewSessionTransactions } from '../utils/storageHelpers';
import path from 'node:path';
const fixture = path.resolve('tests/fixtures/merchant-rule-training.csv');
const rule = [{ merchantKey: 'EXAMPLE SHOP', direction: 'debit', sourceType: 'bank',
  categoryVotes: { dining: 1 }, activeCategoryId: 'dining', status: 'confident',
  lastConfirmedCategoryId: 'dining', lastConfirmedAt: '2025-10-03T00:00:00.000Z',
  sampleDescription: 'EXAMPLE SHOP', totalConfirmations: 1, statusReason: 'single-category' }];

async function restoreRules(page: Page, rules: typeof rule) {
  await page.evaluate(rules => localStorage.setItem('merchant-rule-storage',
    JSON.stringify({ state: { rules }, version: 2 })), rules);
  await page.reload();
}

async function upload(page: Page) {
  await uploadFile(page, fixture, { statementType: 'bank' });
  await waitForUploadCompletion(page);
  const rows = await getReviewSessionTransactions(page);
  expect(rows).toHaveLength(1);
  return rows[0];
}

async function classifyAs(page: Page, result: Record<string, unknown>) {
  await page.route('**/v1/chat/completions', async route => {
    const prompt = route.request().postDataJSON().messages.map((m: { content: string }) => m.content).join('\n');
    expect(prompt).toContain('financial transaction categorization assistant');
    const ids = [...prompt.matchAll(/"id"\s*:\s*"([^"]+)"/g)].map(match => match[1]);
    expect(ids).toHaveLength(1);
    await route.fulfill({ json: { choices: [{ message: { content: JSON.stringify({ [ids[0]]: result }) },
      finish_reason: 'stop' }] } });
  });
}

test.beforeEach(async ({ context, page }) => {
  await setupTestContext(context);
  await context.route('**/v1/models', route => route.fulfill({ json: { data: [{ id: 'test-model' }] } }));
  await classifyAs(page, { classificationStatus: 'resolved', transactionSubType: 'purchase', category: 'groceries', confidence: 0.95 });
  await page.goto('/');
});
test('real persisted rule overrides a deliberately contrasting model result, survives reload and is absent in the control', async ({ page }) => {
  await restoreRules(page, rule);
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await upload(page)).toMatchObject({ description: 'EXAMPLE SHOP', category: 'dining', categorizedBy: 'rule' });
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('merchant-rule-storage') ?? 'null').state.rules)).toEqual(rule);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page).toHaveURL(/\/$/);
    await page.reload();
  }
  await page.evaluate(() => localStorage.removeItem('merchant-rule-storage'));
  await page.reload();
  expect(await upload(page)).toMatchObject({ category: 'groceries', categorizedBy: 'ai' });
});

test('an older shortened rule is retired without rewriting the saved purchase or card statement', async ({ page }) => {
  const row = cardRow({ description: 'APPLETON HOTEL', merchant: 'Appleton Hotel', category: 'dining' });
  const records = await page.evaluate(({ row, cardStatement, rule }) => {
    const transactions = JSON.stringify({ state: { transactions: [row], bankSummaries: [] }, version: 4 });
    const cards = JSON.stringify({ state: { statements: [cardStatement] }, version: 0 });
    localStorage.setItem('transaction-storage', transactions);
    localStorage.setItem('credit-card-storage', cards);
    localStorage.setItem('merchant-rule-storage', JSON.stringify({ version: 1,
      state: { rules: [{ ...rule, sourceType: 'credit_card', merchantKey: 'APPLE', sampleDescription: row.description }] } }));
    return { transactions, cards };
  }, { row, cardStatement, rule: rule[0] });
  await page.reload();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('merchant-rule-storage')!).state.rules)).toEqual([]);
  expect(await page.evaluate(() => ({ transactions: localStorage.getItem('transaction-storage'),
    cards: localStorage.getItem('credit-card-storage') }))).toEqual(records);
  await restoreRules(page, rule);
  expect(await upload(page)).toMatchObject({ category: 'dining', categorizedBy: 'rule' });
});

test('a shared prefix is not enough to apply another merchant’s category', async ({ page }) => {
  await restoreRules(page, [{ ...rule[0], merchantKey: 'EXAMPLE SHOP (NORTH)', sampleDescription: 'EXAMPLE SHOP (NORTH)' }]);
  expect(await upload(page)).toMatchObject({ description: 'EXAMPLE SHOP', category: 'groceries', categorizedBy: 'ai' });
});

for (const classification of [
  { classificationStatus: 'unresolved', reason: 'The purpose is unknown.' },
  { classificationStatus: 'resolved', transactionSubType: 'charge', category: 'fees', confidence: 0.95 },
]) {
  test(`a dining rule leaves a ${classification.transactionSubType ?? 'missing subtype'} for review`, async ({ page }) => {
    await restoreRules(page, rule);
    await classifyAs(page, classification);
    const row = await upload(page);
    expect(row.reviewReasons).toContain('classification_unresolved');
    expect(row.categorizedBy).not.toBe('rule');
    expect(row.category).not.toBe('dining');
    await page.locator('tbody tr').filter({ hasText: 'EXAMPLE SHOP' }).getByRole('cell').last().getByRole('button').nth(-2).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText(classification.transactionSubType ? /Category conflict: .*Dining.*Charge/ : /Model explanation: The purpose is unknown/)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: /confirm.*import/i })).toBeDisabled();
  });
}
