import { test, expect } from '@playwright/test';
import { setupTestContext, mockCategorizationAPI, freezeBrowserDate } from '../e2e/helpers/e2eHelpers';

/**
 * Integration tests for the Total Outstanding widget on the Credit Cards page.
 *
 * Drives the full user-visible flow on a real browser:
 *   localStorage → Zustand hydration → outstandingByCard (lib/analytics) → TotalOutstandingWidget → DOM
 *
 * The widget sums unpaid card debt across cards and shows a per-card breakdown. It is isPaid-aware:
 * a paid card contributes 0 and is dropped from the breakdown. No LLM is involved; mockCategorizationAPI
 * is applied only to match the existing Credit Cards page integration pattern and prevent any stray
 * network error from the page's background work.
 */

function makeStatement(overrides: Record<string, unknown>) {
  return {
    id: 'cc-1',
    fileName: 'hdfc.pdf',
    parseDate: '2026-04-06',
    cardLastFour: '1234',
    cardIssuer: 'HDFC',
    statementPeriod: { start: '2026-03-01', end: '2026-03-31' },
    statementDate: '2026-04-05',
    paymentDueDate: '2026-04-25',
    totalDue: 25000,
    minimumDue: 1250,
    creditLimit: 200000,
    availableCredit: 175000,
    previousBalance: 20000,
    paymentsReceived: 0,
    purchasesAndCharges: 25000,
    isPaid: false,
    ...overrides,
  };
}

test.describe('Credit Cards Total Outstanding widget', () => {
  test('all unknown dues show no numeric outstanding total or debt-free claim', async ({ context, page }) => {
    await context.addInitScript(statement => localStorage.setItem('credit-card-storage', JSON.stringify({
      state: { statements: [statement] }, version: 0,
    })), makeStatement({ totalDue: null, minimumDue: null, creditLimit: null }));
    await page.goto('/credit-cards');
    const widget = page.getByText('Known outstanding subtotal', { exact: true }).locator('xpath=ancestor::*[@data-slot="card"]');
    await expect(widget).toContainText('Amount due not available');
    await expect(widget).toContainText('HDFC ****1234');
    await expect(widget.getByText(/₹\s*0/)).toHaveCount(0);
  });
  test.beforeEach(async ({ context }) => {
    await setupTestContext(context);
    await mockCategorizationAPI(context);
    await freezeBrowserDate(context, '2026-04-20');
  });

  test('an undated unpaid statement remains visible with an unknown deadline after reload', async ({ page }) => {
    await page.goto('/credit-cards');
    await page.evaluate(statement => {
      localStorage.setItem('credit-card-storage', JSON.stringify({ state: { statements: [statement] }, version: 0 }));
    }, makeStatement({ statementDate: null, statementPeriod: { start: null, end: null }, paymentDueDate: null }));
    await page.reload();
    await expect(page.getByText('Total Outstanding').first()).toBeVisible();
    await expect(page.getByText('Due date not available').first()).toBeVisible();
    await expect(page.getByText(/Statement date unknown/).first()).toBeVisible();
    await expect(page.locator('body')).not.toContainText('Healthy Payment Behavior');
    await expect(page.locator('body')).not.toContainText('1970');
    await expect(page.locator('body')).not.toContainText('All caught up!');
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('credit-card-storage')!).state.statements[0]);
    expect(saved.statementDate).toBeNull();
    expect(saved.paymentDueDate).toBeNull();
  });

  test('latest-transaction fallback is labelled as estimated, not saved as an actual statement date', async ({ page }) => {
    await page.goto('/credit-cards');
    await page.evaluate(statement => {
      localStorage.setItem('credit-card-storage', JSON.stringify({ state: { statements: [statement] }, version: 0 }));
    }, makeStatement({ statementDate: null, statementPeriod: { start: null, end: null },
      lastTransactionDate: '2026-04-15', paymentDueDate: null }));
    await page.reload();
    await expect(page.getByText('Date estimated from latest transaction: 15 Apr 2026').first()).toBeVisible();
    await expect(page.getByText('Due date not available').first()).toBeVisible();
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('credit-card-storage')!).state.statements[0]);
    expect(saved.statementDate).toBeNull();
    expect(saved.statementPeriod.end).toBeNull();
    expect(new Date(saved.lastTransactionDate).toISOString()).toBe('2026-04-15T00:00:00.000Z');
  });

  test('an older import does not replace the selected statement, and marking paid updates mounted totals', async ({ page }) => {
    await page.goto('/credit-cards');
    await page.evaluate(statements => {
      localStorage.setItem('credit-card-storage', JSON.stringify({ state: { statements }, version: 0 }));
    }, [makeStatement({ id: 'new', statementDate: null, statementPeriod: { start: null, end: '2026-03-31' }, totalDue: 25000 }),
      makeStatement({ id: 'old', statementDate: '2026-03-05', totalDue: 10000 })]);
    await page.reload();
    const outstanding = page.getByRole('region', { name: 'Card outstanding' });
    await expect(outstanding.getByLabel('Outstanding amount')).toHaveText('₹25,000');
    await expect(page.getByText('Statement period end: 31 Mar 2026').first()).toBeVisible();
    await page.getByRole('button', { name: /Mark.*Paid/i }).first().click();
    await expect(outstanding.getByLabel('Outstanding amount')).toHaveText('₹0');
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('credit-card-storage')!).state.statements);
    expect(saved.find((s: { id: string; isPaid: boolean }) => s.id === 'new').isPaid).toBe(true);
    expect(saved.find((s: { id: string; isPaid: boolean }) => s.id === 'old').isPaid).toBe(false);
  });

  test('two unpaid cards → total = sum, with a per-card breakdown line', async ({ context, page }) => {
    await context.addInitScript((statements) => {
      window.localStorage.setItem('credit-card-storage', JSON.stringify({
        state: { statements },
        version: 0,
      }));
    }, [
      makeStatement({ id: 'cc-1', cardIssuer: 'HDFC', cardLastFour: '1234', totalDue: 25000 }),
      makeStatement({ id: 'cc-2', cardIssuer: 'Amex', cardLastFour: '5678', totalDue: 15000 }),
    ]);

    await page.goto('/credit-cards');
    await expect(page.getByText('Total Outstanding').first()).toBeVisible({ timeout: 10000 });

    // Total = 25,000 + 15,000 = 40,000.
    await expect(page.getByLabel('Outstanding amount', { exact: true })).toHaveText('₹40,000');
    // Breakdown joins each card's outstanding with " + ": ₹25,000 + ₹15,000.
    await expect(page.getByRole('region', { name: 'Card outstanding' })).toContainText(/₹.*25,?000\s*\+\s*₹.*15,?000/);
  });

  test('single unpaid card → total shown, no per-card breakdown line', async ({ context, page }) => {
    // The per-card breakdown ("₹X + ₹Y") only renders when more than one card is owed. One card
    // exercises that threshold through the full pipeline. (A paid card's exclusion is covered at the
    // unit layer — outstandingByCard + the widget spec — where it isn't entangled with the card grid,
    // which legitimately re-displays every statement's totalDue as "Amount Due".)
    await context.addInitScript((statements) => {
      window.localStorage.setItem('credit-card-storage', JSON.stringify({
        state: { statements },
        version: 0,
      }));
    }, [
      makeStatement({ id: 'cc-1', cardIssuer: 'HDFC', cardLastFour: '1234', totalDue: 7500 }),
    ]);

    await page.goto('/credit-cards');
    await expect(page.getByText('Total Outstanding').first()).toBeVisible({ timeout: 10000 });

    // Total = the one card's 7,500.
    await expect(page.getByLabel('Outstanding amount', { exact: true })).toHaveText('₹7,500');
    // No breakdown joiner — the "₹… + ₹…" line is absent with a single owed card.
    await expect(page.getByRole('region', { name: 'Card outstanding' })).not.toContainText(/₹.*\+\s*₹/);
  });

  test('no credit-card data → empty state, widget not rendered', async ({ page }) => {
    await page.goto('/credit-cards');
    await expect(page.getByRole('heading', { name: 'No Credit Card Data' })).toBeVisible({ timeout: 10000 });
    await expect(page.getByText('Total Outstanding')).toHaveCount(0);
  });

  test.describe('calendar dates in a timezone west of UTC', () => {
    test.use({ timezoneId: 'America/New_York' });
    test('preserves printed statement and due days instead of shifting them to yesterday', async ({ page }) => {
      await page.goto('/credit-cards');
      await page.evaluate(statement => {
        localStorage.setItem('credit-card-storage', JSON.stringify({ state: { statements: [statement] }, version: 0 }));
      }, makeStatement({ statementDate: '2026-04-05', paymentDueDate: '2026-04-25' }));
      await page.reload();
      await expect(page.getByText('Statement date: 05 Apr 2026').first()).toBeVisible();
      await expect(page.getByText('25 Apr · 6 days').first()).toBeVisible();
      const savedDates = await page.evaluate(() => {
        const saved = JSON.parse(localStorage.getItem('credit-card-storage')!).state.statements[0];
        return { statement: saved.statementDate, due: saved.paymentDueDate };
      });
      expect(savedDates).toEqual({ statement: '2026-04-05', due: '2026-04-25' });
      await page.reload();
      await expect(page.getByText('Statement date: 05 Apr 2026').first()).toBeVisible();
      await expect(page.getByText('25 Apr · 6 days').first()).toBeVisible();
    });
  });
});
