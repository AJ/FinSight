import { test, expect } from '@playwright/test';
import {
  skipIfNoLiveLLM,
  seedLiveLLMSettings,
  waitForUploadOrFailure,
  getReviewSession,
  getMerchantRules,
  setupConsoleCapture,
  dumpLogsOnFailure,
  elapsedSince,
  VALID_CATEGORIES,
  getTransactionsFromStore,
} from '@tests/e2e/helpers/liveTestHelpers';
import { uploadFile } from '@tests/e2e/helpers/e2eHelpers';
import { clearAllStorage } from '@tests/utils/storageHelpers';
import * as path from 'path';
import { LLM_TEST_TIMEOUT, BANK_PIPELINE_TIMEOUT } from '@tests/e2e/helpers/liveTimeouts';

const BANK_FIXTURE = path.resolve('tests/fixtures/merchant-rule-live-classification.csv');

const purchases = [
  { description: 'EXAMPLE SHOP', amount: 100 },
  { description: 'RIVER CAFE', amount: 200 },
];

async function editTransactionCategory(
  page: import('@playwright/test').Page,
  description: string,
  original: unknown,
  chosen: string[],
): Promise<string> {
  const row = page.locator('tbody tr').filter({ hasText: description });
  await expect(row).toHaveCount(1);
  // Review places the pencil immediately before Delete, after any warning.
  const edit = row.getByRole('cell').last().getByRole('button').nth(-2);
  await expect(edit).toBeVisible();
  await edit.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  const subtype = dialog.locator('#edit-subtype');
  if (await subtype.inputValue() !== 'purchase') await subtype.selectOption('purchase');
  const select = dialog.locator('#edit-category');
  const current = await select.inputValue();
  const enabled = await select.locator('option:enabled').evaluateAll(options =>
    options.map(option => option.getAttribute('value')));
  const category = ['shopping', 'dining', 'groceries', 'entertainment'].find(id =>
    enabled.includes(id) && id !== original && id !== current && !chosen.includes(id));
  if (!category) throw new Error('Expected a distinct purchase category for ' + description);
  expect(VALID_CATEGORIES.has(category)).toBe(true);
  await select.selectOption(category);
  await dialog.getByRole('button', { name: /save/i }).click();
  await expect(dialog).not.toBeVisible();
  return category;
}

test.describe('Rules Engine — Live LLM', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeEach(async ({ context }) => {
    skipIfNoLiveLLM();
    await clearAllStorage(context);
    await seedLiveLLMSettings(context);
  });

  for (const count of [1, 2]) {
    test(`learns ${count} manual corrections and reapplies each to the right merchant after reload`, async ({ page }) => {
      test.setTimeout(LLM_TEST_TIMEOUT);
      const logs = setupConsoleCapture(page);
      const started = Date.now();
      let responses = 0;
      page.on('response', response => {
        if (response.request().method() === 'POST' && response.ok() &&
          new URL(response.url()).pathname.endsWith('/chat/completions')) responses++;
      });
      async function review(label: string) {
        try {
          await waitForUploadOrFailure(page, BANK_PIPELINE_TIMEOUT);
        } catch (err) {
          dumpLogsOnFailure(logs, err, label);
        }
        await expect(page).toHaveURL(/\/review/);
        const session = await getReviewSession(page);
        if (!session) throw new Error('Missing staged transactions');
        expect(session.transactions).toHaveLength(2);
        console.log(label, elapsedSince(started));
        return purchases.map(purchase => {
          const matches = session.transactions.filter(row => row.description === purchase.description);
          expect(matches).toHaveLength(1);
          expect(matches[0]).toMatchObject({ ...purchase, type: 'debit', sourceType: 'bank' });
          return matches[0];
        });
      }

      await page.goto('/');
      await uploadFile(page, BANK_FIXTURE, { statementType: 'bank' });
      const before = await review('rules-first');
      expect(responses).toBeGreaterThan(0);
      const categories: string[] = [];
      for (let i = 0; i < count; i++) {
        categories.push(await editTransactionCategory(page, purchases[i].description, before[i].category, categories));
      }
      expect(new Set(categories).size).toBe(count);
      const confirm = page.getByRole('button', { name: /confirm.*import/i });
      await expect(confirm).toBeEnabled();
      await confirm.click();
      await expect(page).toHaveURL(new URL('/', page.url()).href, { timeout: 15000 });
      await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible();
      const rules = await getMerchantRules(page);
      const saved = await getTransactionsFromStore(page);
      expect(rules).toHaveLength(count);
      expect(saved).toHaveLength(2);
      for (const [i, category] of categories.entries()) {
        const key = purchases[i].description;
        const learned = rules.find(rule => rule.merchantKey === key);
        expect(learned).toMatchObject({ direction: 'debit', sourceType: 'bank',
          activeCategoryId: category, status: 'confident', totalConfirmations: 1 });
        expect(learned?.categoryVotes).toEqual({ [category]: 1 });
        const row = saved.find(row => row.id === before[i].id);
        expect(row).toMatchObject({ ...purchases[i], category, categorizedBy: 'manual', date: before[i].date });
        expect(row?.llmConfidence).toBe(before[i].llmConfidence);
      }

      await page.reload();
      await expect(page.getByRole('button', { name: 'Upload', exact: true }).first()).toBeVisible();
      expect(await getTransactionsFromStore(page)).toEqual(saved);
      expect(await getMerchantRules(page)).toEqual(rules);
      const firstResponses = responses;
      await page.getByRole('button', { name: 'Upload', exact: true }).first().click();
      await expect(page.getByText('Upload Your Statement')).toBeVisible();
      await page.locator('#file-upload').setInputFiles(BANK_FIXTURE);
      await page.getByRole('button', { name: /import anyway/i }).click();
      const after = await review('rules-reupload');
      expect(responses).toBeGreaterThan(firstResponses);
      for (const [i, row] of after.entries()) {
        expect(row.date).toBe(before[i].date);
        if (i < count) {
          expect(row).toMatchObject({ categorizedBy: 'rule', category: categories[i], transactionSubType: 'purchase' });
        } else {
          expect(row.categorizedBy).not.toBe('rule');
        }
      }
      expect(await getMerchantRules(page)).toEqual(rules);
    });
  }
});
