import { test, expect, type Page } from '@playwright/test';
import { setupTestContext, freezeBrowserDate } from '../e2e/helpers/e2eHelpers';

/**
 * Integration tests for the Net Position widget on the dashboard.
 *
 * Drives the full user-visible flow on a real browser:
 *   localStorage → Zustand hydration → analyzeNetPosition (lib/analytics) → NetPositionWidget → DOM
 *
 * The widget reads bank + card + transaction state and renders bank balance minus unpaid card
 * debt, with data-quality warnings. No LLM is involved, so no LLM mock is needed; the only mock is
 * the default settings/onboarding seed from setupTestContext.
 *
 * The clock is frozen because the widget defaults `now` to `new Date()` and its staleness gates
 * (bank balance older than 45 days; card statement lagging the bank by 45 days) are all relative to
 * that "now" — a real clock would make the assertions date-dependent.
 */

// Frozen "today" for the widget's `new Date()`.
const NOW = '2026-04-20';

const BANK_SUMMARY = {
  id: 'bank-1',
  accountNumber: null,
  bankName: null,
  statementDate: '2026-04-01',
  openingBalance: 0,
  closingBalance: 50000,
  statementPeriodStart: '2026-03-01',
  statementPeriodEnd: '2026-03-31',
};

// One transaction purely to clear the dashboard's empty-state gate (page returns the welcome
// screen when transactions.length === 0). Transaction dates do not update the recorded balance.
const GATE_TXN = {
  id: 'gate-1',
  date: '2026-03-15',
  description: 'March Salary',
  amount: 90000,
  type: 'credit',
  category: 'income',
  merchant: 'Employer',
  localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
  sourceType: 'bank',
};

const CC_STATEMENT = {
  id: 'cc-1',
  fileName: 'hdfc.pdf',
  parseDate: '2026-04-06',
  cardLastFour: '1234',
  cardIssuer: 'HDFC',
  statementPeriod: { start: '2026-03-01', end: '2026-03-31' },
  statementDate: '2026-04-05',
  paymentDueDate: '2026-04-25',
  totalDue: 10000,
  minimumDue: 500,
  creditLimit: 200000,
  availableCredit: 190000,
  previousBalance: 8000,
  paymentsReceived: 0,
  purchasesAndCharges: 10000,
  isPaid: false,
};

async function expectTooltip(page: Page, buttonName: string, message: string) {
  const button = page.getByRole('button', { name: buttonName, exact: true });
  await button.focus();
  await expect(page.getByRole('tooltip')).toContainText(message);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await button.evaluate(element => element.blur());
}

test.describe('Dashboard Net Position widget', () => {
  test.beforeEach(async ({ context }) => {
    await setupTestContext(context);
    await freezeBrowserDate(context, NOW);
  });

  test('07G later activity leaves recorded balance, date and Net Position unchanged after reload', async ({ page }) => {
    await page.goto('/');
    await page.evaluate(({ bank, cc, txn }) => {
      localStorage.setItem('transaction-storage', JSON.stringify({ state: {
        transactions: [
          { ...txn, date: '2026-04-02', amount: 100, type: 'debit', transactionSubType: 'purchase', category: 'shopping' },
          { ...txn, id: 'investment', date: '2026-04-03', amount: 200, type: 'debit', transactionSubType: 'investment', category: 'investment' },
          { ...txn, id: 'payment', date: '2026-04-04', amount: 50, type: 'debit', transactionSubType: 'debt', category: 'cc_bill_payment' },
          { ...txn, id: 'transfer', date: '2026-04-05', amount: 700, transactionSubType: 'self_transfer', category: 'transfer' },
          { ...txn, id: 'card-purchase', date: '2026-04-06', amount: 300, type: 'debit', transactionSubType: 'purchase', category: 'shopping', sourceType: 'credit_card' },
          { ...txn, id: 'card-payment', date: '2026-04-04', amount: 50, transactionSubType: 'debt', category: 'cc_bill_payment', sourceType: 'credit_card' },
        ], bankSummaries: [{ ...bank, closingBalance: 1000 }], selectedIds: [],
      }, version: 4 }));
      localStorage.setItem('credit-card-storage', JSON.stringify({ state: { statements: [{ ...cc, totalDue: 200 }] }, version: 0 }));
    }, { bank: BANK_SUMMARY, cc: CC_STATEMENT, txn: GATE_TXN });
    for (let reload = 0; reload < 2; reload++) {
      await page.reload();
      const widget = page.getByRole('group', { name: 'Recorded Bank Balance', exact: true }).locator('xpath=ancestor::*[@data-slot="card"][1]');
      await expect(widget).toContainText('₹1,000');
      await expect(widget).toContainText('₹800');
      await expectTooltip(page, 'Bank balance details', 'Statement period end: 31 Mar 2026.');
      await expect(widget).not.toContainText('One bank balance used');
      await expect(widget.locator('[title]')).toHaveCount(0);
      await expectTooltip(page, 'About estimated net position', 'One bank balance used; other bank accounts are not included.');
      await expectTooltip(page, 'About estimated net position', 'Later purchases and payments are not included. Statements marked as paid contribute zero outstanding.');
      await expectTooltip(page, 'HDFC ****1234 details', 'Later payments and purchases are not reflected.');
      const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('transaction-storage')!).state);
      expect(saved.bankSummaries[0].closingBalance).toBe(1000);
      expect(saved.transactions).toHaveLength(6);
    }
  });

  test('multiple cards retain dated recorded debt without inventing a combined bank balance after reload', async ({ context, page }) => {
    await context.addInitScript(({ bank, cc, txn }) => {
      localStorage.setItem('transaction-storage', JSON.stringify({ state: { transactions: [txn], selectedIds: [], bankSummaries: [
        { ...bank, bankName: 'Example Bank', accountNumber: '123456781111', closingBalance: 5000 },
        { ...bank, id: 'second-bank', accountNumber: '2222', statementPeriodEnd: '2026-03-30', closingBalance: 9000 },
      ] }, version: 4 }));
      localStorage.setItem('credit-card-storage', JSON.stringify({ state: { statements: [
        { ...cc, id: 'older-month', statementDate: '2025-12-01', totalDue: 7000 },
        { ...cc, id: 'older-card', statementDate: '2026-01-01', totalDue: 1000 },
        { ...cc, id: 'fresh-card', cardLastFour: '5678', totalDue: 2000 },
        { ...cc, id: 'paid-card', cardLastFour: '9012', statementDate: '2026-01-01', totalDue: 3000, isPaid: true },
        { ...cc, id: 'missing-amount', cardLastFour: '3456', totalDue: null },
      ] }, version: 0 }));
    }, { bank: BANK_SUMMARY, cc: CC_STATEMENT, txn: GATE_TXN });
    await page.goto('/');
    for (let visit = 0; visit < 2; visit++) {
      const widget = page.getByRole('group', { name: 'Recorded Bank Balance', exact: true }).locator('xpath=ancestor::*[@data-slot="card"][1]');
      await expect(widget).toContainText('₹2,000');
      await expect(widget).toContainText('₹5,000');
      await expect(widget).toContainText('Example Bank · ****1111');
      await expect(widget).not.toContainText('123456781111');
      await expect(widget).not.toContainText('One bank balance used');
      await expect(widget).toContainText('HDFC ****1234');
      await expect(widget).toContainText('1 Jan 2026');
      await expect(widget).not.toContainText('recorded outstanding retained');
      await expect(widget).toContainText('HDFC ****5678');
      await expect(widget).toContainText('5 Apr 2026');
      await expect(widget).toContainText('HDFC ****9012');
      await expect(widget).toContainText('₹0');
      await expect(widget).toContainText('HDFC ****3456');
      await expect(widget).toContainText('Unavailable');
      await expect(widget).toContainText('Partial');
      await expect(widget).toContainText('Paid');
      await expect(widget.getByRole('button', { name: 'HDFC ****9012 details' })).not.toHaveClass(/text-amber/);
      await expect(widget.getByLabel('Estimated net position amount')).toHaveText('₹2,000');
      await expectTooltip(page, 'HDFC ****1234 details', 'recorded outstanding retained');
      await expectTooltip(page, 'HDFC ****3456 details', 'amount due not available');
      await expectTooltip(page, 'About estimated net position', 'One bank balance used');
      await expect(widget).not.toContainText('stale, excluded');
      await expect(widget).not.toContainText('₹7,000');
      if (visit === 0) {
        await expect(widget.getByText('Estimated Net Position', { exact: true })).toHaveCount(1);
        const amountTop = await widget.getByLabel('Estimated net position amount').boundingBox();
        const bankTop = await widget.getByRole('group', { name: 'Recorded Bank Balance', exact: true }).boundingBox();
        expect(amountTop).not.toBeNull();
        expect(bankTop).not.toBeNull();
        expect(amountTop!.y).toBeLessThan(bankTop!.y);
        const about = widget.getByRole('button', { name: 'About estimated net position' });
        await about.hover();
        await expect(page.getByRole('tooltip')).toContainText('One bank balance used');
        await page.keyboard.press('Escape');
        await expect(page.getByRole('tooltip')).toHaveCount(0);
        await page.mouse.move(0, 0);
        const account = widget.getByRole('button', { name: /Bank account: Example Bank/ });
        const bankAmount = widget.getByText('₹5,000', { exact: true });
        const accountBox = await account.boundingBox();
        const balanceBox = await bankAmount.boundingBox();
        if (!accountBox || !balanceBox) throw new Error('Missing desktop balance row');
        expect(accountBox.x + accountBox.width).toBeLessThanOrEqual(balanceBox.x);
        expect(Math.abs(accountBox.y + accountBox.height / 2 - balanceBox.y - balanceBox.height / 2)).toBeLessThan(2);
        await widget.screenshot({ path: 'output/playwright/net-position-desktop-20261006.png' });
        await page.setViewportSize({ width: 390, height: 844 });
        const sidebar = page.getByRole('complementary', { name: 'Main navigation' });
        await expect(sidebar).toHaveCSS('width', '64px');
        await expect(widget.getByLabel('Estimated net position amount')).toHaveText('₹2,000');
        expect(await widget.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
        await expect(widget.getByRole('button', { name: 'Bank balance details' })).toBeInViewport();
        await widget.screenshot({ path: 'output/playwright/net-position-mobile-20261006.png' });
      }
      await page.reload();
    }
  });

  test('long identities and large amounts remain readable with narrow navigation', async ({ context, page }) => {
    await context.addInitScript(({ bank, cc, txn }) => {
      localStorage.setItem('transaction-storage', JSON.stringify({ state: {
        transactions: [txn], selectedIds: [], bankSummaries: [{ ...bank, bankName: 'A Long Example Bank Name', accountNumber: '00001234', closingBalance: 123456789.12 }],
      }, version: 4 }));
      localStorage.setItem('credit-card-storage', JSON.stringify({ state: { statements: [
        { ...cc, cardIssuer: 'A Long Example Card Issuer Name', totalDue: 23456789.12 },
        { ...cc, id: 'unknown-card', cardLastFour: '5678', totalDue: null },
      ] }, version: 0 }));
    }, { bank: BANK_SUMMARY, cc: CC_STATEMENT, txn: GATE_TXN });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    const widget = page.getByRole('group', { name: 'Recorded Bank Balance', exact: true }).locator('xpath=ancestor::*[@data-slot="card"][1]');
    await expect(widget).toContainText('A Long Example Bank Name');
    await expect(widget).toContainText('A Long Example Card Issuer Name');
    await expect(widget).toContainText('Unavailable');
    expect(await widget.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    // Scroll width alone misses two labels painted on top of one another.
    const headline = widget.getByLabel('Estimated net position amount');
    await expect(headline).toHaveText('₹10,00,00,000');
    expect(await headline.evaluate(element => {
      const text = document.createRange();
      text.selectNodeContents(element);
      return text.getClientRects().length;
    })).toBe(1);
    for (const label of [
      widget.getByRole('button', { name: /Bank account: A Long Example Bank Name/ }),
      widget.getByText('CC Outstanding', { exact: true }),
      widget.getByText('A Long Example Card Issuer Name ****1234', { exact: true }),
    ]) {
      const row = label.locator('xpath=ancestor::*[contains(concat(" ", normalize-space(@class), " "), " grid ")][1]');
      const amount = row.locator(':scope > :nth-child(2)');
      const labelBox = await label.boundingBox();
      const amountBox = await amount.boundingBox();
      if (!labelBox || !amountBox) throw new Error('Balance row is missing its label or amount');
      expect(labelBox.y + labelBox.height).toBeLessThanOrEqual(amountBox.y + 1);
    }
    await widget.screenshot({ path: test.info().outputPath('large-amounts.png') });
    await widget.scrollIntoViewIfNeeded();
    await expect(widget.getByRole('button', { name: 'Bank balance details' })).toBeInViewport();
    await widget.getByRole('button', { name: 'A Long Example Card Issuer Name ****1234 details' }).scrollIntoViewIfNeeded();
    await expect(widget.getByRole('button', { name: 'A Long Example Card Issuer Name ****1234 details' })).toBeInViewport();
    // The dev server badge can cover the centre of this button. Keep a real
    // pointer click and Playwright's actionability checks at its clear top edge.
    await page.getByRole('button', { name: 'Expand navigation' }).click({ position: { x: 9, y: 5 } });
    await expect(page.getByRole('complementary', { name: 'Main navigation' })).toHaveCSS('width', '224px');
    await expect(widget.getByLabel('Estimated net position amount')).toBeVisible();
    expect(await widget.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  });

  test('Dashboard and Credit Cards both use the current bill when a newer one is future-dated', async ({ context, page }) => {
    await context.addInitScript(({ bank, cc, txn }) => {
      localStorage.setItem('transaction-storage', JSON.stringify({ state: {
        transactions: [txn], bankSummaries: [bank], selectedIds: [],
      }, version: 4 }));
      localStorage.setItem('credit-card-storage', JSON.stringify({ state: { statements: [
        cc, { ...cc, id: 'future', statementDate: '2026-04-21', totalDue: 30000 },
      ] }, version: 0 }));
    }, { bank: BANK_SUMMARY, cc: CC_STATEMENT, txn: GATE_TXN });
    await page.goto('/');
    await expect(page.getByLabel('Estimated net position amount')).toHaveText('₹40,000');
    await page.goto('/credit-cards');
    await expect(page.getByLabel('Outstanding amount', { exact: true })).toHaveText('₹10,000');
    await expect(page.getByRole('region', { name: 'Card outstanding' })).toContainText('Future-dated statements are excluded');
  });

  test('bank + fresh card → Available = bank balance − card debt, with breakdown', async ({ context, page }) => {
    await context.addInitScript(({ bank, cc, txn }) => {
      window.localStorage.setItem('transaction-storage', JSON.stringify({
        state: { transactions: [txn], bankSummaries: [bank], selectedIds: [] },
        version: 4,
      }));
      window.localStorage.setItem('credit-card-storage', JSON.stringify({
        state: { statements: [cc] },
        version: 0,
      }));
    }, { bank: BANK_SUMMARY, cc: CC_STATEMENT, txn: GATE_TXN });

    await page.goto('/');
    await expect(page.getByText('Estimated Net Position').first()).toBeVisible({ timeout: 10000 });

    // The recorded closing balance stays 50,000 independently of transaction activity.
    await expect(page.getByRole('group', { name: 'Recorded Bank Balance', exact: true })).toBeVisible();
    await expect(page.getByRole('group', { name: 'Recorded Bank Balance' })).toContainText('₹50,000');

    // CC outstanding row present.
    await expect(page.getByText('CC Outstanding').first()).toBeVisible();

    // Available = 50,000 − 10,000 = 40,000. That it is 10k below the bank balance is the proof
    // the card debt was subtracted — no need to assert the minus-sign formatting directly.
    await expect(page.getByText('Estimated Net Position').first()).toBeVisible();
    await expect(page.getByLabel('Estimated net position amount')).toHaveText('₹40,000');
  });

  test('07F shows the selected attached balance date rather than a later generation or period end after reload', async ({ page }) => {
    await page.goto('/');
    await page.evaluate(({ bank, cc, txn }) => {
      const current = { ...bank, id: 'current', statementDate: '2026-04-05', closingBalanceDate: '2026-03-30', closingBalance: 1000 };
      const older = { ...bank, id: 'older', statementDate: '2026-04-10', closingBalanceDate: null,
        statementPeriodStart: '2026-02-01', statementPeriodEnd: '2026-02-28', closingBalance: 800 };
      localStorage.setItem('transaction-storage', JSON.stringify({ state: {
        transactions: [txn], bankSummaries: [older, current], selectedIds: [],
      }, version: 4 }));
      localStorage.setItem('credit-card-storage', JSON.stringify({ state: { statements: [
        { ...cc, statementDate: '2026-03-02', totalDue: 200 },
      ] }, version: 0 }));
    }, { bank: BANK_SUMMARY, cc: CC_STATEMENT, txn: GATE_TXN });
    for (let reload = 0; reload < 2; reload++) {
      await page.reload();
      const widget = page.getByRole('group', { name: 'Recorded Bank Balance', exact: true })
        .locator('xpath=ancestor::*[@data-slot="card"][1]');
      await expectTooltip(page, 'Bank balance details', 'Reported closing-balance date: 30 Mar 2026.');
      await expect(widget).toContainText('₹800');
      await expect(widget.getByText('stale, excluded')).toHaveCount(0);
      const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('transaction-storage')!).state.bankSummaries);
      expect(saved.map((summary: { statementDate: string }) => summary.statementDate)).toEqual(['2026-04-10', '2026-04-05']);
    }
  });

  test('07F discloses an approximate balance date when only generation date is recorded', async ({ page }) => {
    await page.goto('/');
    await page.evaluate(({ bank, cc, txn }) => {
      localStorage.setItem('transaction-storage', JSON.stringify({ state: { transactions: [txn], bankSummaries: [
        { ...bank, statementPeriodEnd: null },
      ], selectedIds: [] }, version: 4 }));
      localStorage.setItem('credit-card-storage', JSON.stringify({ state: { statements: [cc] }, version: 0 }));
    }, { bank: BANK_SUMMARY, cc: CC_STATEMENT, txn: GATE_TXN });
    await page.reload();
    await expectTooltip(page, 'Bank balance details', 'Approximate balance date: 1 Apr 2026.');
    await expectTooltip(page, 'Bank balance details', 'Bank balance date is approximate');
    await expect(page.getByText(/\(reported closing-balance date\)/)).toHaveCount(0);
  });

  test('older known bank balance and unknown card due remain a warned best-effort estimate after reload', async ({ page }) => {
    await page.goto('/');
    await page.evaluate(({ bank, cc, txn }) => {
      localStorage.setItem('transaction-storage', JSON.stringify({ state: { transactions: [txn], bankSummaries: [
        bank, { ...bank, id: 'new-missing', statementDate: '2026-04-10', statementPeriodEnd: '2026-04-09', closingBalance: null },
      ], selectedIds: [] }, version: 4 }));
      localStorage.setItem('credit-card-storage', JSON.stringify({ state: { statements: [
        cc, { ...cc, id: 'unknown', cardIssuer: 'SBI', cardLastFour: '5678', totalDue: null },
      ] }, version: 0 }));
    }, { bank: BANK_SUMMARY, cc: CC_STATEMENT, txn: GATE_TXN });
    for (let reload = 0; reload < 2; reload++) {
      await page.reload();
      const widget = page.getByText('Estimated Net Position', { exact: true }).locator('xpath=ancestor::*[@data-slot="card"]');
      await expect(widget.getByLabel('Estimated net position amount')).toHaveText('₹40,000');
      await expect(widget).toContainText('Partial');
      await expect(widget).toContainText('Unavailable');
      await expectTooltip(page, 'Bank balance details', 'Using an older known bank closing balance');
      await expectTooltip(page, 'SBI ****5678 details', 'amount due not available');
      await expectTooltip(page, 'About estimated net position', 'Incomplete — subtracts known card outstanding only');
    }
  });

  test('missing generation dates use labelled period ends without changing the saved facts', async ({ page }) => {
    await page.goto('/');
    await page.evaluate(({ bank, cc, txn }) => {
      localStorage.setItem('transaction-storage', JSON.stringify({ state: { transactions: [txn], bankSummaries: [bank], selectedIds: [] }, version: 4 }));
      localStorage.setItem('credit-card-storage', JSON.stringify({ state: { statements: [cc] }, version: 0 }));
    }, { bank: { ...BANK_SUMMARY, statementDate: null }, cc: { ...CC_STATEMENT, statementDate: null }, txn: GATE_TXN });
    await page.reload();
    await expectTooltip(page, 'Bank balance details', 'Statement period end: 31 Mar 2026.');
    await expectTooltip(page, 'HDFC ****1234 details', 'Statement period end: 31 Mar 2026');
    await expect(page.getByLabel('Estimated net position amount')).toHaveText('₹40,000');
    const saved = await page.evaluate(() => ({
      bank: JSON.parse(localStorage.getItem('transaction-storage')!).state.bankSummaries[0].statementDate,
      card: JSON.parse(localStorage.getItem('credit-card-storage')!).state.statements[0].statementDate,
    }));
    expect(saved).toEqual({ bank: null, card: null });
  });

  test('a current-view undated bank balance remains a labelled best-effort amount', async ({ page }) => {
    await page.goto('/');
    await page.evaluate(({ bank, cc, txn }) => {
      localStorage.setItem('transaction-storage', JSON.stringify({ state: { transactions: [txn], bankSummaries: [bank], selectedIds: [] }, version: 4 }));
      localStorage.setItem('credit-card-storage', JSON.stringify({ state: { statements: [cc] }, version: 0 }));
    }, { bank: { ...BANK_SUMMARY, statementDate: null, statementPeriodStart: null, statementPeriodEnd: null },
      cc: CC_STATEMENT, txn: GATE_TXN });
    await page.reload();
    await expectTooltip(page, 'Bank balance details', 'Balance date unknown — recorded bank balance used as best effort.');
    await expect(page.getByLabel('Estimated net position amount')).toHaveText('₹40,000');
    await expect(page.getByText(/Recorded bank closing balance date:/)).toHaveCount(0);
  });

  test('card present, no bank statement → no number, shows the no-bank warning', async ({ context, page }) => {
    await context.addInitScript(({ cc, txn }) => {
      window.localStorage.setItem('transaction-storage', JSON.stringify({
        state: { transactions: [txn], bankSummaries: [], selectedIds: [] },
        version: 4,
      }));
      window.localStorage.setItem('credit-card-storage', JSON.stringify({
        state: { statements: [cc] },
        version: 0,
      }));
    }, { cc: CC_STATEMENT, txn: GATE_TXN });

    await page.goto('/');
    await expect(page.getByText('Estimated Net Position').first()).toBeVisible({ timeout: 10000 });

    // No bank anchor → no value. The widget renders the no-bank warning as body text.
    await expect(page.getByText(/No bank statement — net cash position cannot be calculated\./)).toBeVisible({ timeout: 5000 });

    // The title remains, but no numeric breakdown is rendered without bank data.
    const widget = page.getByText('Estimated Net Position', { exact: true }).locator('xpath=ancestor::*[@data-slot="card"][1]');
    await expect(widget.getByRole('group', { name: 'Recorded Bank Balance', exact: true })).toHaveCount(0);
    await expect(widget.locator('.font-mono')).toHaveCount(0);
  });

  test('bank-only records keep the recorded balance visible alongside the card-upload prompt', async ({ context, page }) => {
    await context.addInitScript(({ bank, txn }) => {
      window.localStorage.setItem('transaction-storage', JSON.stringify({
        state: { transactions: [txn], bankSummaries: [bank], selectedIds: [] },
        version: 4,
      }));
      // Bank balance does not depend on card statement presence.
    }, { bank: BANK_SUMMARY, txn: GATE_TXN });

    await page.goto('/');
    await expect(page.getByText(/Upload a credit card statement to see utilization and due dates\./)).toBeVisible({ timeout: 10000 });

    await expect(page.getByRole('group', { name: 'Recorded Bank Balance', exact: true })).toContainText('₹50,000');
    await expect(page.getByLabel('Estimated net position amount')).toHaveText('₹50,000');
    await expect(page.getByText('No card data', { exact: true })).toBeVisible();
  });
});
