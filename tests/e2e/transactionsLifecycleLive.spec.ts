import { test, expect } from '@playwright/test';
import {
  skipIfNoLiveLLM,
  seedLiveLLMSettings,
  waitForUploadOrFailure,
  getReviewSession,
  setupConsoleCapture,
  dumpLogsOnFailure,
  elapsedSince,
  FIXTURES_DIR,
  VALID_CATEGORIES,
  VALID_CATEGORY_SOURCES,
} from '@tests/e2e/helpers/liveTestHelpers';
import { uploadFile } from '@tests/e2e/helpers/e2eHelpers';
import { clearAllStorage, getTransactionsFromStorage, getReviewSessionTransactions } from '@tests/utils/storageHelpers';
import * as path from 'path';
import { LLM_TEST_TIMEOUT, BANK_PIPELINE_TIMEOUT } from '@tests/e2e/helpers/liveTimeouts';
import { bankRow, seedLedger } from './helpers/uiFixtures';

const BANK_FIXTURE = path.join(FIXTURES_DIR, 'bank_statement_noisy.pdf');

test.describe('Transactions Lifecycle — Live LLM', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeEach(async ({ context }) => {
    skipIfNoLiveLLM();
    await clearAllStorage(context);
    await seedLiveLLMSettings(context);
  });

  test('bounded frequency windows survive real import, review, detection and flag display', async ({ page }) => {
    test.setTimeout(180000);
    let classificationSucceeded = false;
    page.on('response', response => {
      if (response.request().method() === 'POST' && response.url().endsWith('/v1/chat/completions') && response.status() === 200) {
        classificationSucceeded = true;
      }
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Upload Statement', exact: true }).click();
    await page.locator('#file-upload').setInputFiles({ name: 'frequency-window-check.csv', mimeType: 'text/csv',
      buffer: Buffer.from(['Date,Description,Debit Amount',
        '2025-10-01T12:00:00Z,BOUNDARY GROCERY SHOP,100',
        '2025-10-02T12:00:00Z,BOUNDARY GROCERY SHOP,200',
        '2025-10-03T12:00:00Z,BOUNDARY GROCERY SHOP,300',
        '2025-10-04T08:00:00Z,CLUSTER GROCERY SHOP,110',
        '2025-10-04T12:00:00Z,CLUSTER GROCERY SHOP,210',
        '2025-10-04T20:00:00Z,CLUSTER GROCERY SHOP,310'].join('\n')) });
    await page.locator('#bank-statement').click();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.waitForURL('**/review', { timeout: 150000 });
    expect(classificationSucceeded).toBe(true);
    expect(await getReviewSessionTransactions(page)).toHaveLength(6);
    for (let index = 0; index < 6; index++) {
      await page.locator('tbody tr').nth(index).getByRole('button').first().click();
      const dialog = page.getByRole('dialog', { name: 'Edit Transaction', exact: true });
      await dialog.locator('#edit-subtype').selectOption('purchase');
      await dialog.locator('#edit-category').selectOption('groceries');
      const save = dialog.getByRole('button', { name: 'Save', exact: true });
      if (await save.isEnabled()) await save.click();
      else await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    }
    await expect(page.getByRole('button', { name: 'Confirm & Import', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Confirm & Import', exact: true }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect.poll(async () => (await getTransactionsFromStorage(page))
      .filter(row => row.description === 'CLUSTER GROCERY SHOP' && row.isAnomaly === true).length).toBe(3);
    const detected = await getTransactionsFromStorage(page);
    expect(detected).toHaveLength(6);
    for (const row of detected.filter(row => row.description === 'BOUNDARY GROCERY SHOP')) expect(row.isAnomaly).not.toBe(true);
    for (const row of detected.filter(row => row.description === 'CLUSTER GROCERY SHOP')) {
      expect(row).toMatchObject({ anomalyTypes: ['unusual_frequency'],
        anomalyDetails: { frequencyCount: 3, frequencyPeriod: '24h' } });
    }
    await page.goto('/transactions');
    await expect(page.getByRole('button', { name: 'Anomaly flags for BOUNDARY GROCERY SHOP', exact: true })).toHaveCount(0);
    const flags = page.getByRole('button', { name: 'Anomaly flags for CLUSTER GROCERY SHOP', exact: true });
    await expect(flags).toHaveCount(3);
    for (let index = 0; index < 3; index++) {
      await flags.nth(index).click();
      await expect(page.getByText('3 transactions within 24 hours.', { exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
    }
    await page.reload();
    expect(await getTransactionsFromStorage(page)).toEqual(detected);
    await expect(page.getByRole('button', { name: 'Anomaly flags for CLUSTER GROCERY SHOP', exact: true })).toHaveCount(3);
    await expect(page.getByRole('button', { name: 'Anomaly flags for BOUNDARY GROCERY SHOP', exact: true })).toHaveCount(0);
  });

  test('repeated-price history retains duplicate targets during a real post-import scan', async ({ page, context }) => {
    test.setTimeout(210000);
    const history = Array.from({ length: 450 }, (_, index) => bankRow({ id: `repeated-${index}`,
      description: `REPEATED MARKET GROCERY PURCHASE TERMINAL ${String(index).padStart(6, '0')} BENGALURU CARD PURCHASE REFERENCE`,
      amount: 100, date: '2025-10-01T12:00:00.000Z' }));
    const isolated = bankRow({ id: 'isolated-price', description: 'UNRELATED PHARMACY PURCHASE',
      amount: 100, date: '2025-10-10T12:00:00.000Z' });
    await seedLedger(context, [...history, isolated]);
    let classificationSucceeded = false;
    page.on('response', response => {
      if (response.request().method() === 'POST' && response.url().endsWith('/v1/chat/completions') && response.status() === 200) {
        classificationSucceeded = true;
      }
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Upload Statement', exact: true }).click();
    await page.locator('#file-upload').setInputFiles({ name: 'fresh-purchases.csv', mimeType: 'text/csv',
      buffer: Buffer.from('Date,Description,Debit Amount\n2025-10-20,FRESH CORNER STORE,100\n2025-10-21,NEW PHARMACY SHOP,100') });
    await page.locator('#bank-statement').click();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.waitForURL('**/review', { timeout: 150000 });
    expect(classificationSucceeded).toBe(true);
    expect(await getReviewSessionTransactions(page)).toHaveLength(2);
    for (let index = 0; index < 2; index++) {
      await page.locator('tbody tr').nth(index).getByRole('button').first().click();
      const dialog = page.getByRole('dialog', { name: 'Edit Transaction', exact: true });
      await dialog.locator('#edit-subtype').selectOption('purchase');
      await dialog.locator('#edit-category').selectOption('groceries');
      const save = dialog.getByRole('button', { name: 'Save', exact: true });
      if (await save.isEnabled()) await save.click();
      else await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    }
    const profile = await page.evaluateHandle(() => {
      const started = performance.now();
      const longTasks: number[] = [];
      const observer = new PerformanceObserver(list => longTasks.push(...list.getEntries().map(entry => entry.duration)));
      observer.observe({ type: 'longtask' });
      let previous = started;
      let longestFrameMs = 0;
      let frames = 0;
      let frame = 0;
      const sample = (now: number) => {
        longestFrameMs = Math.max(longestFrameMs, now - previous);
        previous = now;
        frames++;
        frame = requestAnimationFrame(sample);
      };
      frame = requestAnimationFrame(sample);
      return { stop() {
        longTasks.push(...observer.takeRecords().map(entry => entry.duration));
        observer.disconnect();
        cancelAnimationFrame(frame);
        return { elapsedMs: performance.now() - started, longestFrameMs, frames,
          longTaskCount: longTasks.length, longestTaskMs: Math.max(0, ...longTasks) };
      } };
    });
    await page.getByRole('button', { name: 'Confirm & Import', exact: true }).click();
    // Allow the uncorrected baseline's blocking scan to finish so it can be measured.
    await expect(page).toHaveURL(/\/$/, { timeout: 60000 });
    await expect.poll(async () => (await getTransactionsFromStorage(page))
      .filter(row => row.id === 'repeated-449' && row.isAnomaly === true).length, { timeout: 60000 }).toBe(1);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    console.log('[duplicate-scan browser profile]', JSON.stringify(await profile.evaluate(state => state.stop())));
    await profile.dispose();
    const detected = await getTransactionsFromStorage(page);
    expect(detected).toHaveLength(453);
    for (const original of history) {
      expect(detected.find(row => row.id === original.id)).toMatchObject({
        anomalyDetails: { duplicateOf: original.id === 'repeated-0' ? 'repeated-1' : 'repeated-0' },
      });
    }
    expect(detected.find(row => row.id === isolated.id)?.isAnomaly).not.toBe(true);
    const newRows = detected.filter(row => row.description === 'FRESH CORNER STORE' || row.description === 'NEW PHARMACY SHOP');
    expect(newRows).toHaveLength(2);
    for (const row of newRows) expect(row.isAnomaly).not.toBe(true);
    await page.goto('/transactions');
    await page.getByPlaceholder('Search descriptions...').fill(history[0].description);
    const edit = page.getByRole('button', { name: `Edit ${history[0].description}`, exact: true });
    await expect(edit).toHaveCount(1);
    await edit.click();
    const dialog = page.getByRole('dialog', { name: 'Edit Transaction', exact: true });
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.reload();
    expect(await getTransactionsFromStorage(page)).toEqual(detected);
  });

  test('AI categorization produces valid categories and edits persist', async ({ page }) => {
    test.setTimeout(LLM_TEST_TIMEOUT);
    const consoleLogs = setupConsoleCapture(page);
    const t0 = Date.now();

    await page.goto('/');
    await uploadFile(page, BANK_FIXTURE, { statementType: 'bank' });
    console.log(`[txn-life] upload: ${elapsedSince(t0)}`);

    try {
      await waitForUploadOrFailure(page, BANK_PIPELINE_TIMEOUT);
    } catch (err) {
      dumpLogsOnFailure(consoleLogs, err, 'txn-life');
    }
    console.log(`[txn-life] pipeline done: ${elapsedSince(t0)}`);

    await expect(page).toHaveURL(/\/review/);

    const session = await getReviewSession(page);
    expect(session).not.toBeNull();

    // Every transaction must have a category from the valid set
    for (const txn of session!.transactions) {
      const cat = String(txn.category ?? '');
      expect(
        VALID_CATEGORIES.has(cat),
        `Transaction "${txn.description ?? txn.merchant}" has invalid category "${cat}"`,
      ).toBe(true);
    }

    // Unresolved rows have an explanation instead of an assigned category source.
    for (const txn of session!.transactions) {
      if (Array.isArray(txn.reviewReasons) && txn.reviewReasons.includes('classification_unresolved')) {
        expect(txn.classificationIssue).toMatchObject({ kind: 'unresolved', message: expect.stringMatching(/\S/) });
        expect(txn.categorizedBy).toBeUndefined();
      } else {
        expect(VALID_CATEGORY_SOURCES.has(String(txn.categorizedBy))).toBe(true);
      }
    }
    const editable = session!.transactions.find(t => t.categorizedBy === 'ai' &&
      Array.isArray(t.reviewReasons) && !t.reviewReasons.length);
    if (!editable) throw new Error('Expected a fully classified AI transaction');

    // Count by source for visibility
    const sourceCounts: Record<string, number> = {};
    for (const txn of session!.transactions) {
      const src = String(txn.categorizedBy ?? 'unknown');
      sourceCounts[src] = (sourceCounts[src] ?? 0) + 1;
    }
    console.log(`[txn-life] source breakdown: ${JSON.stringify(sourceCounts)}`);

    const original = String(editable.description);
    await page.locator('tbody tr').filter({ hasText: original }).first().getByRole('button').first().click();
    await expect(page.locator('#edit-desc')).toHaveValue(original);
    const corrected = original + ' (reviewed)';
    await page.locator('#edit-desc').fill(corrected);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(async () => (await getReviewSessionTransactions(page))
      .find(t => t.id === editable.id)?.description).toBe(corrected);
    const beforeReload = await getReviewSessionTransactions(page);
    expect(beforeReload.find(t => t.id === editable.id)).toMatchObject({
      amount: editable.amount, category: editable.category, type: editable.type,
    });
    await page.reload();
    await page.waitForLoadState('domcontentloaded');

    const sessionAfterReload = await getReviewSession(page);
    expect(sessionAfterReload).not.toBeNull();
    expect(sessionAfterReload!.transactions).toHaveLength(session!.transactions.length);
    expect(sessionAfterReload!.transactions).toEqual(beforeReload);
    await expect(page.getByText(corrected, { exact: true })).toBeVisible();

    console.log(`[txn-life] total: ${elapsedSince(t0)}`);
  });
});
