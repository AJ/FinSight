import { test, expect } from '@playwright/test';
import { uploadFile, waitForUploadCompletion, setupTestContext, mockCategorizationAPI } from '@tests/e2e/helpers/e2eHelpers';
import { getReviewSessionTransactions, validateTransactionShape, clearAllStorage } from '@tests/utils/storageHelpers';
import { mockLLMResponse } from '@tests/mocks/llmMocker';
import * as path from 'path';

import { expectReviewRows, BANK_CLEAN_ROWS, BANK_PDF_POSTINGS, CC_CLEAN_ROWS } from './helpers/importContracts';

const FIXTURES_DIR = path.resolve(__dirname, '../fixtures');

test.describe('Upload → Full Pipeline E2E', () => {
  test.beforeEach(async ({ page, context }) => {
    await clearAllStorage(context);
    await setupTestContext(context);
    await mockCategorizationAPI(context);
    await page.goto('/');
  });

  test('should upload a bank statement CSV, parse it, and show results', async ({ page }) => {
    await uploadFile(page, path.join(FIXTURES_DIR, 'bank_clean.csv'));
    await waitForUploadCompletion(page);

    const txns = await getReviewSessionTransactions(page);
    await expectReviewRows(page, BANK_CLEAN_ROWS, 'bank');

    const amazonTxn = txns.find((t) => (t.description as string)?.includes('AMAZON IN'));
    expect((amazonTxn?.amount as number)).toBe(1299);
    expect(amazonTxn?.type).toBe('debit');

    txns.forEach((txn, i: number) => {
      const errors = validateTransactionShape(txn, i);
      expect(errors).toEqual([]);
    });
  });

  test('should upload a CC statement CSV and parse it successfully', async ({ page }) => {
    await uploadFile(page, path.join(FIXTURES_DIR, 'cc_clean.csv'), { statementType: 'credit_card' });
    await waitForUploadCompletion(page);

    const txns = await getReviewSessionTransactions(page);
    await expectReviewRows(page, CC_CLEAN_ROWS, 'credit_card');
    expect(await page.evaluate(() => {
      const session = JSON.parse(sessionStorage.getItem('review-session-v1') || '{}');
      return { statementType: session.statementType, format: session.format, fileName: session.fileName };
    })).toEqual({ statementType: 'credit_card', format: 'csv', fileName: 'cc_clean.csv' });

    txns.forEach((txn, i: number) => {
      const errors = validateTransactionShape(txn, i);
      expect(errors).toEqual([]);
    });
  });

  test('noisy CSV cannot be confirmed as a complete import', async ({ page }) => {
    await uploadFile(page, path.join(FIXTURES_DIR, 'bank_noisy.csv'));
    await waitForUploadCompletion(page);

    await expect(page.getByText('Extraction incomplete', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Confirm & Import', exact: true })).toBeDisabled();
    const txns = await getReviewSessionTransactions(page);
    expect(txns.map(row => row.description)).toContain('AMAZON IN PURCHASE');
    txns.forEach((txn, index) => expect(validateTransactionShape(txn, index)).toEqual([]));
  });
});

test.describe('PDF Upload Happy Path', () => {
  test.beforeEach(async ({ page, context }) => {
    await clearAllStorage(context);
    await setupTestContext(context);
    // Use mockLLMResponse instead of mockCategorizationAPI — PDF pipeline
    // goes through full LLM extraction (type detection, summary, transactions)
    await mockLLMResponse(page, 'valid_transactions', { statementType: 'bank', transactions: BANK_PDF_POSTINGS, contextLength: 16384 });
    await page.goto('/');
  });

  test('PDF extracts successfully with valid LLM mock', async ({ page }) => {
    await uploadFile(page, path.join(FIXTURES_DIR, 'import-bank-statement.pdf'), { statementType: 'bank' });
    await waitForUploadCompletion(page);

    // Verify we landed on the review page
    await expect(page).toHaveURL(/\/review/);

    // Verify transactions were extracted and stored in review session
    const txns = await getReviewSessionTransactions(page);
    await expectReviewRows(page, BANK_PDF_POSTINGS.map(row => [row.description, row.amount, row.type]), 'bank');

    // Validate shape of every extracted transaction
    txns.forEach((txn, i: number) => {
      const errors = validateTransactionShape(txn, i);
      expect(errors).toEqual([]);
    });
  });

  test('PDF type detection selects correct type via auto-detect', async ({ page }) => {
    await uploadFile(page, path.join(FIXTURES_DIR, 'import-bank-statement.pdf'), { statementType: 'auto' });
    await waitForUploadCompletion(page);

    // Verify redirect to review page — auto-detect flow succeeded
    await expect(page).toHaveURL(/\/review/);

    await expectReviewRows(page, BANK_PDF_POSTINGS.map(row => [row.description, row.amount, row.type]), 'bank');
  });
});
