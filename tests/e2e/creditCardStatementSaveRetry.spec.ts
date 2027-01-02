import { test, expect } from '@playwright/test';
import { setupTestContext } from './helpers/e2eHelpers';
import { expectImportDashboard } from './helpers/importContracts';
import { cardRow, cardStatement, seedLedger } from './helpers/uiFixtures';
import { getReviewSessionTransactions, getTransactionsFromStorage } from '../utils/storageHelpers';

const confirmBtn = (page: import('@playwright/test').Page) =>
  page.getByRole('button', { name: /confirm.*import/i });

async function expectStorageSaveError(page: import('@playwright/test').Page) {
  await expect(page.getByText('The statement was not fully saved due to a browser error. Its storage limit may have been reached.', { exact: true })).toBeVisible();
  await expect(page.getByText('Some transactions may already have been saved. Check Transactions before retrying to avoid duplicates.', { exact: true })).toBeVisible();
}

// The user chose Import Anyway. The earlier purchase must survive, and the
// new copy should appear exactly once, only after the statement also saves.
// Reloading removes the simulated storage failure so the user can retry.
// FIXME(A-25): The ledger can already contain the new copy after a failed
// statement write. Once fixed, verify both the unchanged ledger and the retry
// pass, then remove the known-issue label and keep this regression test.
test('[Known issue A-25] a failed card statement save leaves transactions unchanged and retry saves one copy', async ({ context, page }) => {
  await setupTestContext(context);
  const incoming = cardRow({ id: 'reviewed-posting', amount: 125, description: 'Stationery purchase',
    cardIssuer: 'Example Bank', cardLastFour: '0001', sourceFileHash: 'b'.repeat(64) });
  await seedLedger(context, [{ ...incoming, id: 'prior-posting' }], [{
    ...cardStatement, fileName: 'reviewed-card.pdf', cardIssuer: 'Example Bank', cardLastFour: '0001',
    totalDue: 125, previousBalance: 0, purchasesAndCharges: 125,
  }]);
  await page.goto('/');
  const before = await getTransactionsFromStorage(page);
  await page.evaluate(row => sessionStorage.setItem('review-session-v1', JSON.stringify({
    transactions: [row], originalCategoryIds: { [row.id]: row.category }, currency: row.localCurrency,
    format: 'pdf', statementType: 'credit_card', fileName: 'reviewed-card.pdf',
    parseDate: '2025-12-01T00:00:00.000Z', warnings: [],
    sourceMetadata: { isDuplicateImport: true, sourceFileHash: row.sourceFileHash },
    statementSummary: { cardIssuer: 'Example Bank', cardLastFour: '0001', statementDate: '2025-11-30',
      totalDue: 125, previousBalance: 0, purchasesAndCharges: 125, paymentsReceived: 0 },
  })), incoming);
  await page.goto('/review');
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key: string, value: string) {
      if (this === localStorage && key === 'credit-card-storage') {
        throw new DOMException('Failed writing the card statement', 'QuotaExceededError');
      }
      return write.call(this, key, value);
    };
  });
  await expect(confirmBtn(page)).toBeEnabled();
  await confirmBtn(page).click();
  await expectStorageSaveError(page);
  await expect(page).toHaveURL(/\/review$/);
  expect.soft(await getTransactionsFromStorage(page), 'The failed save must not publish reviewed rows').toEqual(before);
  expect((await getReviewSessionTransactions(page)).map(row => row.id)).toEqual(['reviewed-posting']);
  await page.reload();
  await expect(confirmBtn(page)).toBeEnabled();
  await confirmBtn(page).click();
  await expectImportDashboard(page);
  await page.reload();
  expect((await getTransactionsFromStorage(page)).map(row => row.id)).toEqual(['prior-posting', 'reviewed-posting']);
  const statements: unknown = await page.evaluate(() => JSON.parse(localStorage.getItem('credit-card-storage') ?? '{}').state?.statements);
  expect(statements).toMatchObject([
    { id: cardStatement.id, cardIssuer: 'Example Bank', cardLastFour: '0001', totalDue: 125 },
    { cardIssuer: 'Example Bank', cardLastFour: '0001', totalDue: 125 },
  ]);
});
