import { test, expect } from '@playwright/test';
import { clearAllStorage } from '@tests/utils/storageHelpers';
import { setupTestContext } from '@tests/e2e/helpers/e2eHelpers';

for (const [refund, suggested, canAllocate] of [
  [228.09, 0, false],
  [227.69, 0, true],
  [227.59, 1, true],
] as const) {
  test(`Budget Plan uses the net of two purchases and a ${refund} refund`, async ({ page, context }) => {
    await clearAllStorage(context);
    await setupTestContext(context);
    const transactions = [100.04, 128.05, refund].map((amount, index) => ({
      id: `groceries-${index}`, date: `2026-03-1${index}T12:00:00.000Z`,
      description: index === 2 ? 'Market refund' : 'Market purchase', amount,
      type: index === 2 ? 'credit' : 'debit', sourceType: 'bank',
      transactionSubType: index === 2 ? 'refund' : 'purchase', category: 'groceries',
      localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, isInternational: false,
    }));
    await context.addInitScript(rows => {
      localStorage.setItem('transaction-storage', JSON.stringify({
        state: { transactions: rows, selectedIds: [], isCategorizing: false, categorizeProgress: '' },
        version: 4,
      }));
    }, transactions);
    await page.goto('/budget?tab=plan&month=2026-04');
    await expect(page.getByText(/Average of recorded budget activity in 1 month: Mar 2026/)).toBeVisible();
    const total = page.getByLabel('Total Budget', { exact: true });
    const use = page.getByRole('button', { name: /Use suggested/ });
    if (suggested) {
      await use.click();
      await expect(total).toHaveValue('1');
    } else {
      await expect(use).toHaveCount(0);
      await expect(page.getByText(/Enter a positive budget/)).toBeVisible();
      await expect(total).toHaveValue('');
    }
    await total.fill('3000');
    const autoFill = page.getByRole('button', { name: 'Auto-fill', exact: true });
    if (canAllocate) await expect(autoFill).toBeEnabled();
    else await expect(autoFill).toBeDisabled();
  });
}
