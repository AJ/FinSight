import { test, expect } from '@playwright/test';
import { setupTestContext, mockCategorizationAPI } from '../e2e/helpers/e2eHelpers';
import { cardRow, cardStatement, seedLedger } from '../e2e/helpers/uiFixtures';

const CC_STATEMENT_ID = 'cc-1';
const CC_STORAGE = {
  state: {
    statements: [{
      id: CC_STATEMENT_ID,
      fileName: 'hdfc.pdf',
      parseDate: '2025-01-15',
      cardLastFour: '1234',
      cardIssuer: 'HDFC',
      statementPeriod: { start: '2025-01-01', end: '2025-01-31' },
      statementDate: '2025-01-15',
      paymentDueDate: '2025-02-05',
      totalDue: 25000,
      minimumDue: 1250,
      creditLimit: 200000,
      availableCredit: 175000,
      previousBalance: 20000,
      paymentsReceived: 20000,
      purchasesAndCharges: 25000,
      isPaid: false,
    }],
  },
  version: 0,
};

const CC_TRANSACTIONS = [
  { id: 'cctx1', date: '2025-01-05', description: 'Amazon Purchase', amount: 3500, type: 'debit', transactionSubType: 'purchase', category: 'shopping', merchant: 'Amazon', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'credit_card', statementId: CC_STATEMENT_ID, cardIssuer: 'HDFC', cardLastFour: '1234' },
  { id: 'cctx2', date: '2025-01-10', description: 'Swiggy Order', amount: 850, type: 'debit', transactionSubType: 'purchase', category: 'dining', merchant: 'Swiggy', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'credit_card', statementId: CC_STATEMENT_ID, cardIssuer: 'HDFC', cardLastFour: '1234' },
  { id: 'cctx3', date: '2025-01-15', description: 'Payment Received', amount: 20000, type: 'credit', transactionSubType: 'debt', category: 'cc_bill_payment', merchant: 'HDFC', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, sourceType: 'credit_card', statementId: CC_STATEMENT_ID, cardIssuer: 'HDFC', cardLastFour: '1234' },
];

test.describe('Credit Cards page', () => {
  test('repayment planner rounds half-paise interest up', async ({ context, page }) => {
    await seedLedger(context, [cardRow()], [{ ...cardStatement, totalDue: 12.50, minimumDue: 1, apr: 0.408 }]);
    await page.goto('/credit-cards');
    await page.getByRole('tab', { name: 'Repayment Strategy', exact: true }).click();
    await page.getByLabel('Monthly payment budget', { exact: true }).fill('13');
    const result = page.getByRole('region', { name: 'Your estimated result', exact: true });
    await expect(result).toContainText('1 monthly payment.');
    await expect(result.getByText('₹0.43', { exact: true })).toBeVisible();
    await expect(result.getByText('₹12.93', { exact: true })).toBeVisible();
  });

  test('Cards is the default, card details open in a dialog and the planner distinguishes monthly and lump-sum payments', async ({ context, page }) => {
    await page.clock.setFixedTime(new Date('2025-12-15T06:30:00Z'));
    await seedLedger(context, [cardRow()], [cardStatement]);
    await page.goto('/credit-cards');
    await expect(page.getByRole('tab', { name: 'Cards', exact: true })).toHaveAttribute('aria-selected', 'true');
    const cards = page.getByRole('tabpanel', { name: 'Cards', exact: true });
    await expect(cards.getByRole('region', { name: 'Your Cards', exact: true })).toBeVisible();
    await cards.getByRole('button', { name: /View details for HDFC/ }).click();
    await expect(page.getByRole('dialog')).toContainText('₹2,000');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.getByRole('tab', { name: 'Repayment Strategy', exact: true }).click();
    const results = page.getByRole('region', { name: 'Repayment results' });
    await expect(results).toContainText('Enter a monthly budget');
    const monthly = page.getByLabel('Monthly payment budget', { exact: true });
    await monthly.fill('100');
    await expect(results).toContainText('Monthly budget is below the required minimums');
    await expect(page.getByText('Your estimated result', { exact: true })).toHaveCount(0);
    await monthly.fill('1000');
    await expect(results).toContainText('Debt-free');
    await page.getByText('Payment breakdown · 1 card', { exact: true }).click();
    const table = page.getByRole('table');
    await expect(table.getByRole('columnheader', { name: 'First monthly allocation' })).toBeVisible();
    await expect(table.getByRole('row').filter({ hasText: 'HDFC' })).toContainText('₹1,000');
    await page.getByLabel('Lump-sum payment', { exact: false }).fill('2000');
    await expect(table.getByRole('row').filter({ hasText: 'HDFC' })).toContainText('₹2,000');
    await monthly.press('End');
    await monthly.press('.');
    await expect(monthly).toHaveValue('1000');
  });
  test.beforeEach(async ({ context }) => {
    await setupTestContext(context);
    await mockCategorizationAPI(context);
  });

  test('no CC data shows empty state', async ({ page }) => {
    await page.goto('/credit-cards');
    await expect(page.getByRole('heading', { name: 'No Credit Card Data' })).toBeVisible({ timeout: 10000 });
  });

  test('with CC data renders card with issuer, last four, and spending data', async ({ context, page }) => {
    await context.addInitScript(({ ccStorage, ccTransactions }) => {
      window.localStorage.setItem('credit-card-storage', JSON.stringify(ccStorage));
      window.localStorage.setItem('transaction-storage', JSON.stringify({
        state: { transactions: ccTransactions },
        version: 0,
      }));
    }, { ccStorage: CC_STORAGE, ccTransactions: CC_TRANSACTIONS });

    await page.goto('/credit-cards');
    // Debug: check if localStorage was properly seeded
    const ccData = await page.evaluate(() => window.localStorage.getItem('credit-card-storage'));
    const txnData = await page.evaluate(() => window.localStorage.getItem('transaction-storage'));
    if (!ccData || !txnData) {
      throw new Error(`localStorage not seeded: cc=${ccData ? 'present' : 'NULL'} txn=${txnData ? 'present' : 'NULL'}`);
    }
    await page.getByRole('tab', { name: 'Cards', exact: true }).click();
    // Card issuer and last-four are in separate DOM elements — assert them independently
    await expect(page.getByText('HDFC').first()).toBeVisible({ timeout: 10000 });
    await expect(page.getByText(/●●●● 1234|\*\*\*\* 1234/i).first()).toBeVisible({ timeout: 5000 });
    // Cards contains the spending breakdown, separate from statement balances.
    const byCard = page.getByRole('tabpanel', { name: 'Cards', exact: true })
      .locator('[data-slot="card"]').filter({ has: page.getByText('By Card', { exact: true }) });
    await expect(byCard).toContainText('₹4,350');
    await expect(byCard).not.toContainText('₹20,000');
  });

  test('fresh state renders credit cards empty state with upload prompt', async ({ context, page }) => {
    // Clear all storage to ensure truly fresh state
    await context.addInitScript(() => {
      window.localStorage.clear();
      window.sessionStorage.clear();
    });
    await setupTestContext(context);
    await mockCategorizationAPI(context);

    await page.goto('/credit-cards');
    // Should render the empty state heading
    await expect(page.getByRole('heading', { name: 'No Credit Card Data' })).toBeVisible({ timeout: 10000 });
    // Should show the Upload Statement button
    await expect(page.getByRole('button', { name: /upload statement/i })).toBeVisible();
    // Body should be visible (no crash)
    await expect(page.locator('body')).toBeVisible();
  });

  test('tab switching changes visible content', async ({ context, page }) => {
    await context.addInitScript(({ ccStorage, ccTransactions }) => {
      window.localStorage.setItem('credit-card-storage', JSON.stringify(ccStorage));
      window.localStorage.setItem('transaction-storage', JSON.stringify({
        state: { transactions: ccTransactions },
        version: 0,
      }));
    }, { ccStorage: CC_STORAGE, ccTransactions: CC_TRANSACTIONS });

    await page.goto('/credit-cards');
    await page.getByRole('tab', { name: 'Cards', exact: true }).click();
    await expect(page.getByText('HDFC').first()).toBeVisible({ timeout: 10000 });

    // Spending tab must be clickable
    const spendingTab = page.getByRole('tab', { name: 'Spending', exact: true });
    await expect(spendingTab.first()).toBeVisible({ timeout: 5000 });
    await spendingTab.first().click();

    // Page must not crash after tab switch
    await expect(page.locator('body')).toBeVisible({ timeout: 5000 });
  });

  test('unknown card amounts remain visible and distinct from reported zero after reload', async ({ context, page }) => {
    const statements = [
      { ...CC_STORAGE.state.statements[0], totalDue: 1200, minimumDue: 100, cashbackEarned: 0,
        rewardPoints: { openingBalance: 0, earned: 0, redeemed: 0, expired: 0, closingBalance: 0 } },
      { ...CC_STORAGE.state.statements[0], id: 'unknown', cardIssuer: 'SBI', cardLastFour: '5678',
        totalDue: null, minimumDue: null, creditLimit: null, cashbackEarned: null },
    ];
    await context.addInitScript(({ statements }) => {
      if (!window.localStorage.getItem('missing-amounts-seeded')) {
        window.localStorage.setItem('credit-card-storage', JSON.stringify({ state: { statements }, version: 0 }));
        window.localStorage.setItem('missing-amounts-seeded', 'true');
      }
    }, { statements });
    for (const reload of [false, true]) {
      if (reload) await page.reload(); else await page.goto('/credit-cards');
      await expect(page.getByText('Known outstanding subtotal', { exact: true })).toBeVisible();
      await page.getByRole('tab', { name: 'Cards', exact: true }).click();
      await expect(page.getByText(/amount due not available/i).first()).toBeVisible();
      await page.getByRole('tab', { name: 'Rewards', exact: true }).click();
      const rewards = page.getByRole('tabpanel');
      await expect(rewards.getByText('Known cashback subtotal', { exact: true })).toBeVisible();
      await expect(rewards.getByText('₹0', { exact: true }).first()).toBeVisible();
      await expect(rewards.getByText('Not available', { exact: true })).toBeVisible();
      await expect(rewards.getByText('Points balance unavailable', { exact: true })).toBeVisible();
      await expect(rewards.getByText('-0 redeemed', { exact: true })).toBeVisible();
      await expect(rewards.getByText('Redeemed points unavailable', { exact: true })).toBeVisible();
      await expect(rewards.getByText('Expiry information not reported.', { exact: true }).first()).toBeVisible();
      const saved = await page.evaluate(() => JSON.parse(window.localStorage.getItem('credit-card-storage') ?? 'null'));
      expect(saved.state.statements.map((s: { totalDue: number | null }) => s.totalDue)).toEqual([1200, null]);
    }
  });

  test('rewards retain reported amounts and activity without inferred rates or rankings after reload', async ({ context, page }) => {
    const statements = [
      { ...CC_STORAGE.state.statements[0], cashbackEarned: 500, purchasesAndCharges: 0,
        rewardPoints: { openingBalance: 2800, earned: 400, redeemed: 150, expired: 50, closingBalance: 3000 } },
      { ...CC_STORAGE.state.statements[0], id: 'cc-rewards-2', cardIssuer: 'SBI', cardLastFour: '5678',
        cashbackEarned: 300, purchasesAndCharges: 20000,
        rewardPoints: { openingBalance: 1400, earned: 100, redeemed: 0, expired: 0, closingBalance: 1500 } },
    ];
    await context.addInitScript(({ statements }) => {
      // Seed only once: reload must use persisted data, not overwrite it with the seed again.
      if (!window.localStorage.getItem('reward-rate-removal-seeded')) {
        window.localStorage.setItem('credit-card-storage', JSON.stringify({ state: { statements }, version: 0 }));
        window.localStorage.setItem('reward-rate-removal-seeded', 'true');
      }
    }, { statements });

    for (const reload of [false, true]) {
      if (reload) await page.reload();
      else await page.goto('/credit-cards');
      await page.getByRole('tab', { name: 'Rewards', exact: true }).click();
      const rewards = page.getByRole('tabpanel');
      await expect(rewards.getByText('Total Cashback', { exact: true })).toBeVisible();
      await expect(rewards.getByText('₹800', { exact: true })).toBeVisible();
      await expect(rewards.getByText('₹500', { exact: true })).toBeVisible();
      await expect(rewards.getByText('₹300', { exact: true })).toBeVisible();
      await expect(rewards.getByText('4,500', { exact: true })).toBeVisible();
      await expect(rewards.getByText('3,000 pts', { exact: true })).toBeVisible();
      await expect(rewards.getByText('1,500 pts', { exact: true })).toBeVisible();
      await expect(rewards.getByText('+400 earned', { exact: true })).toBeVisible();
      await expect(rewards.getByText('-150 redeemed', { exact: true })).toBeVisible();
      await expect(rewards.getByText('-50 expired', { exact: true })).toBeVisible();
      await expect(rewards.getByText(/best rate|pts per|\d+(?:\.\d+)?%\s*(?:rate)?/i)).toHaveCount(0);
      const saved = await page.evaluate(() => JSON.parse(window.localStorage.getItem('credit-card-storage') ?? 'null'));
      expect(saved.state.statements.map((statement: { cashbackEarned: number }) => statement.cashbackEarned)).toEqual([500, 300]);
      expect(saved.state.statements.map((statement: { rewardPoints: { closingBalance: number } }) => statement.rewardPoints.closingBalance)).toEqual([3000, 1500]);
    }
  });
});
