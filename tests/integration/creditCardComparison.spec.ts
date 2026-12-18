import { test, expect, type Page } from '@playwright/test';
import { setupTestContext } from '../e2e/helpers/e2eHelpers';
import { cardRow, seedLedger } from '../e2e/helpers/uiFixtures';
import { TransactionType } from '@/models/TransactionType';

test.beforeEach(async ({ context }) => setupTestContext(context));

test('card details distinguish empty USD totals from mixed billed currencies', async ({ context, page }) => {
  const usd = { code: 'USD', symbol: '$', name: 'US Dollar' };
  await seedLedger(context, [
    cardRow({ amount: 25, localCurrency: usd }),
    cardRow({ id: 'payment', cardLastFour: '5678', statementId: 'cc-2', description: 'Payment received',
      type: TransactionType.Credit, transactionSubType: 'debt', category: 'cc_bill_payment', amount: 50, localCurrency: usd }),
    cardRow({ id: 'usd', cardLastFour: '9876', statementId: 'cc-3', amount: 25, localCurrency: usd }),
    cardRow({ id: 'inr-small', cardLastFour: '9876', statementId: 'cc-3', amount: 10, category: 'shopping' }),
    cardRow({ id: 'inr-large', cardLastFour: '9876', statementId: 'cc-3', amount: 400, category: 'dining' }),
  ]);
  await page.goto('/credit-cards');
  const list = page.getByRole('region', { name: 'Spending by card' });
  const card = (digits: string) => list.getByRole('button', { name: 'View details for HDFC ****' + digits });
  await expect(card('5678')).toContainText('$0');
  await card('1234').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Cashback deducted$0');
  await expect(dialog.getByRole('region', { name: 'Credits' })).toContainText('$0');
  await page.keyboard.press('Escape');
  await card('9876').click();
  await expect(dialog.getByRole('listitem')).toHaveText([/₹400/, /₹10/, /\$25/]);
  await expect(dialog).toContainText('No recorded cashback');
  await expect(dialog).not.toContainText('₹0');
});

async function setupComparison(page: Page) {
  await page.goto('/credit-cards');
  await page.evaluate(() => {
    const currency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
    const transactions = [
      { id: 'purchase', amount: 1000, type: 'debit', transactionSubType: 'purchase', category: 'groceries' },
      { id: 'refund', amount: 200, type: 'credit', transactionSubType: 'refund', category: 'groceries' },
      { id: 'cashback', amount: 50, type: 'credit', transactionSubType: 'rewards', category: 'cashback' },
      { id: 'payment', amount: 900, type: 'credit', transactionSubType: 'debt', category: 'cc_bill_payment' },
    ].map(row => ({ ...row, description: row.id, date: '2025-11-10', localCurrency: currency,
      sourceType: 'credit_card', cardIssuer: 'Issuer', cardLastFour: '1234' }));
    transactions.push(
      { ...transactions[0], id: 'historical', date: '2025-09-10', amount: 100 },
      { ...transactions[1], id: 'unknown', amount: 60, cardIssuer: '', cardLastFour: '' },
      { ...transactions[1], id: 'second-card', amount: 20, cardIssuer: 'Second issuer', cardLastFour: '5678' },
    );
    localStorage.setItem('transaction-storage', JSON.stringify({ state: { transactions, bankSummaries: [], selectedIds: [] }, version: 4 }));
    localStorage.setItem('credit-card-storage', JSON.stringify({ state: { statements: [{
      id: 'statement', cardIssuer: 'Issuer', cardLastFour: '1234', fileName: 'comparison-test',
      statementDate: '2025-12-02', parseDate: '2025-12-02', paymentDueDate: '2025-12-22',
      statementPeriod: { start: '2025-11-02', end: '2025-12-01' }, totalDue: 500,
      minimumDue: 10, creditLimit: 10000, availableCredit: 9500, previousBalance: null,
      purchasesAndCharges: null, paymentsReceived: null, isPaid: false,
    }] }, version: 0 }));
  });


  const spending = page.getByRole('tabpanel', { name: 'Spending', exact: true });
  const cards = page.getByRole('tabpanel', { name: 'Cards', exact: true });
  const widget = (title: string) => (title === 'By Card' ? cards : spending)
    .locator('[data-slot="card"]').filter({ has: page.getByText(title, { exact: true }) });
  const selectTab = async (name: string) => page.getByRole('tab', { name, exact: true }).click();
  const choose = async (label: string, value: string) => {
    await page.getByRole('combobox', { name: label }).click();
    await page.getByRole('option', { name: value, exact: true }).click();
  };
  const checkStatement = async () => {
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('credit-card-storage')!));
    expect(saved.state.statements[0].totalDue).toBe(500);
    expect(saved.state.statements[0].paymentDueDate).toBe('2025-12-22');
    await expect(cards.getByText('Your Cards', { exact: true })).toBeVisible();
  };
  const assertScrollBoundaries = async () => {
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBeLessThanOrEqual(1);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    const sidebar = await page.locator('aside').boundingBox();
    expect(sidebar!.y).toBe(0);
    expect(sidebar!.height).toBe(page.viewportSize()!.height);
    const scroller = page.locator('div.flex-1.overflow-y-auto').first();
    expect(await scroller.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
    await scroller.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect(widget('Period Comparison').getByRole('table')).toBeInViewport();
    await expect(widget('Period Comparison').locator('caption')).toHaveText('Net category spending in the previous and current calendar periods. Cashback is a separate deduction.');
    await scroller.evaluate(element => { element.scrollTop = 0; });
  };

  return { spending, cards, widget, selectTab, choose, checkStatement, assertScrollBoundaries };
}

test('one spending period controls every widget without nested tabs or page-height jumps', async ({ page }) => {
  const { spending, cards, widget, selectTab, choose, checkStatement, assertScrollBoundaries } = await setupComparison(page);
  for (let reload = 0; reload < 2; reload++) {
    await page.reload();
    await expect(cards).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Cards', exact: true })).toHaveAttribute('aria-selected', 'true');
    await selectTab('Spending');
    await expect(spending).toBeVisible();
    await expect(spending.getByRole('tab')).toHaveCount(0);
    await expect(spending.getByText('By Card', { exact: true })).toHaveCount(0);
    await expect(spending.getByText('Your Cards', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('tab', { name: 'Spending Analysis', exact: true })).toHaveCount(0);
    await expect(page.getByRole('combobox', { name: 'Ending month' })).toHaveText('Dec 2025');
    await choose('Ending month', 'Nov 2025');
    await expect(page.getByRole('combobox', { name: 'Period length' })).toContainText('3 months');
    await assertScrollBoundaries();
    await choose('Period length', '1 month');
    await expect(widget('Period Comparison')).toContainText('₹670');
    const comparisonBox = await widget('Period Comparison').boundingBox();
    await widget('Period Comparison').getByRole('button', { name: 'Bar chart', exact: true }).click();
    await expect(widget('Period Comparison').getByRole('table')).toHaveCount(0);
    await expect(widget('Period Comparison').getByLabel('Comparison periods')).toContainText('Previous · Oct 2025');
    await expect(widget('Period Comparison').getByLabel('Comparison periods')).toContainText('Current · Nov 2025');
    await expect(widget('Period Comparison').getByRole('img')).toBeVisible();
    await expect(widget('Period Comparison')).toContainText('₹670');
    // Desktop chart area is 576px; the table remains 384px.
    expect(Math.abs((await widget('Period Comparison').boundingBox())!.height - comparisonBox!.height - 192)).toBeLessThan(2);
    await widget('Period Comparison').getByRole('button', { name: 'Table', exact: true }).click();
    await expect(widget('Period Comparison').getByRole('rowheader', { name: 'Cashback deduction' })).toBeVisible();
    await expect(widget('Spending Breakdown').getByLabel('Analysis reconciliation')).toContainText('Grouped spending after refunds₹720');
    await expect(spending.getByText('By Category', { exact: true })).toHaveCount(0);
    await expect(spending.getByText('Top Merchants', { exact: true })).toHaveCount(0);
    const breakdownBox = await widget('Spending Breakdown').boundingBox();
    await choose('Group by', 'Domestic / International');
    await widget('Spending Breakdown').getByRole('button', { name: 'Table', exact: true }).click();
    await expect(widget('Spending Breakdown').getByRole('rowheader', { name: 'Domestic', exact: true }).locator('..')).toContainText('₹720');
    await expect(widget('Spending Breakdown').getByRole('rowheader', { name: 'International', exact: true }).locator('..')).toContainText('₹0');
    expect(Math.abs((await widget('Spending Breakdown').boundingBox())!.height - breakdownBox!.height)).toBeLessThan(2);
    await choose('Group by', 'Merchant');
    await expect(widget('Spending Breakdown').getByLabel('Analysis reconciliation')).toContainText('Net card spending₹670');
    await choose('Group by', 'Category');
    await selectTab('Cards');
    await checkStatement();
    const cardsSection = cards.getByRole('region', { name: 'Your Cards', exact: true });
    const cardsBox = await cardsSection.boundingBox();
    const spendingBox = await widget('By Card').boundingBox();
    expect(spendingBox!.x).toBeGreaterThanOrEqual(cardsBox!.x + cardsBox!.width);
    expect(Math.abs(spendingBox!.y - cardsBox!.y)).toBeLessThan(2);
    const visibleCardBox = await cardsSection.locator('[data-slot="card"]').first().boundingBox();
    expect(Math.abs(cardsBox!.width - spendingBox!.width)).toBeLessThan(2);
    expect(Math.abs(cardsBox!.height - spendingBox!.height)).toBeLessThan(2);
    expect(visibleCardBox!.height).toBeLessThan(cardsBox!.height);
    const expand = cardsSection.getByRole('button', { name: 'Show details for Issuer 1234' });
    await expand.focus();
    await page.keyboard.press('Enter');
    await expect(cardsSection.getByRole('button', { name: 'Hide details for Issuer 1234' })).toHaveAttribute('aria-expanded', 'true');
    await expect(cardsSection.getByText('Stmt Period', { exact: true })).toBeVisible();
    await cardsSection.getByRole('button', { name: 'Hide details for Issuer 1234' }).click();
    await expect(cardsSection.getByText('Stmt Period', { exact: true })).toHaveCount(0);
    await expect(cards.getByText('The selected period applies to spending, not statement balances or due dates.', { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'What the spending period filters' }).focus();
    await expect(page.getByRole('tooltip')).toContainText('Statement balances and due dates are unchanged');
    await page.keyboard.press('Escape');
    await expect(cards.getByText('By Category', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('combobox', { name: 'Period length' })).toContainText('1 month');
    await expect(widget('By Card')).toContainText('5 spending transactions · Nov 2025');
    await expect(widget('By Card')).toContainText('₹670');
    const body = widget('By Card').getByRole('region', { name: 'Spending by card' });
    await expect(body).toContainText('Unknown card');
    await expect(body).toContainText('-₹60');
    await expect(body).toContainText('Second issuer ****5678');
    await expect(body).toContainText('-₹20');
    const detail = body.getByRole('button', { name: 'View details for Issuer ****1234', exact: true });
    await expect(detail).toContainText('₹750');
    await expect(detail).not.toContainText('₹900');
    await detail.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Groceries');
    await expect(dialog).toContainText('₹800');
    await expect(dialog).toContainText('Cashback');
    await expect(dialog).toContainText('₹50');
    await dialog.getByRole('button', { name: 'Close card details', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await choose('Ending month', 'Sep 2025');
    await expect(widget('By Card')).toContainText('1 spending transaction · Sep 2025');
    await expect(widget('By Card')).toContainText('₹100');
    await expect(widget('By Card')).not.toContainText('Unknown card');
    await checkStatement();
    await selectTab('Spending');
    await expect(widget('Period Comparison')).toContainText('₹100');
    await expect(widget('Spending Breakdown').getByLabel('Analysis reconciliation')).toContainText('Net card spending₹100');
    await choose('Ending month', 'Oct 2025');
    await expect(widget('Spending Breakdown')).toContainText('No grouped spending in this period');
    await expect(widget('Period Comparison')).toContainText('₹100');
    await selectTab('Cards');
    await expect(widget('By Card')).toContainText('No recorded spending');
    await checkStatement();
    await choose('Ending month', 'Nov 2025');
    await choose('Period length', '6 months');
    await expect(widget('By Card')).toContainText('₹770');
    await selectTab('Repayment Strategy');
    await expect(page.getByRole('combobox', { name: 'Period length' })).toHaveCount(0);
    await selectTab('Spending');
    await expect(page.getByRole('combobox', { name: 'Period length' })).toContainText('6 months');
    await expect(widget('Period Comparison')).toContainText('₹770');
  }
  await spending.screenshot({ path: 'output/playwright/cards-split-spending-desktop.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  const navigation = page.getByRole('complementary', { name: 'Main navigation' });
  await expect(navigation).toHaveCSS('width', '64px');
  // The development badge can cover the middle of the collapsed toggle.
  await navigation.getByRole('button', { name: 'Expand navigation' }).click({ position: { x: 9, y: 5 } });
  await expect(navigation).toHaveCSS('width', '224px');
  await navigation.getByRole('button', { name: 'Collapse navigation' }).click();
  await expect(navigation).toHaveCSS('width', '64px');
  await expect(page.getByRole('combobox', { name: 'Ending month' })).toBeVisible();
  const comparison = widget('Period Comparison');
  expect(await comparison.getByRole('region', { name: 'Category comparison table' }).evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
  expect(await comparison.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await spending.screenshot({ path: 'output/playwright/cards-split-spending-mobile.png' });
  await selectTab('Cards');
  await checkStatement();
  const mobileCards = await cards.getByRole('region', { name: 'Your Cards', exact: true }).boundingBox();
  const mobileSpending = await widget('By Card').boundingBox();
  expect(mobileSpending!.y).toBeGreaterThanOrEqual(mobileCards!.y + mobileCards!.height);
  expect(Math.abs(mobileSpending!.x - mobileCards!.x)).toBeLessThan(2);
  await cards.screenshot({ path: 'output/playwright/cards-split-cards-mobile.png' });

});

test('many cards scroll within their panels and preserve spending controls', async ({ page }) => {
  const { cards, widget, selectTab, choose, assertScrollBoundaries } = await setupComparison(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.evaluate(() => {
    const stored = JSON.parse(localStorage.getItem('transaction-storage')!);
    const template = stored.state.transactions[0];
    stored.state.transactions = Array.from({ length: 18 }, (_, index) => ({
      ...template, id: 'layout-' + index, amount: 12000 + index * 3700,
      date: '2025-' + ['09', '10', '11'][index % 3] + '-10',
      cardIssuer: 'A longer card issuer name ' + index, cardLastFour: String(index).padStart(4, '0'),
      category: ['groceries', 'shopping', 'dining', 'education', 'travel', 'entertainment'][index % 6],
    }));
    localStorage.setItem('transaction-storage', JSON.stringify(stored));
    const cardStorage = JSON.parse(localStorage.getItem('credit-card-storage')!);
    const statement = cardStorage.state.statements[0];
    cardStorage.state.statements = Array.from({ length: 6 }, (_, index) => ({
      ...statement, id: 'card-statement-' + index,
      cardIssuer: 'A longer card issuer name ' + index, cardLastFour: String(index).padStart(4, '0'),
    }));
    localStorage.setItem('credit-card-storage', JSON.stringify(cardStorage));
  });
  await page.reload();
  await selectTab('Cards');
  const cardPanel = cards.getByRole('region', { name: 'Your Cards', exact: true });
  const cardList = cardPanel.getByRole('region', { name: 'Your cards list', exact: true });
  await expect(cardList.locator('[data-slot="card"]')).toHaveCount(6);
  expect(await cardList.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
  const panelBox = await cardPanel.boundingBox();
  const comparisonBox = await widget('By Card').boundingBox();
  expect(Math.abs(panelBox!.height - comparisonBox!.height)).toBeLessThan(2);
  expect(Math.abs(panelBox!.width - comparisonBox!.width)).toBeLessThan(2);
  const tile = cardList.locator('[data-slot="card"]').first();
  expect(await tile.evaluate(element => element.classList.contains('hover:border-primary'))).toBe(false);
  const listBox = await cardList.boundingBox();
  const tileBox = await tile.boundingBox();
  expect(tileBox!.height).toBeLessThan(panelBox!.height);
  expect(tileBox!.x).toBeGreaterThan(listBox!.x);
  expect(tileBox!.x + tileBox!.width).toBeLessThan(listBox!.x + listBox!.width);
  await cardList.getByRole('button', { name: 'Show details for A longer card issuer name 0 0000' }).click();
  expect(Math.abs((await cardPanel.boundingBox())!.height - panelBox!.height)).toBeLessThan(2);
  await cardList.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(cardList.getByRole('button', { name: 'Show details for A longer card issuer name 5 0005' })).toBeInViewport();
  await cardPanel.screenshot({ path: 'output/playwright/cards-panel-many-cards.png' });
  const body = widget('By Card').getByRole('region', { name: 'Spending by card' });
  await expect(body.getByRole('button', { name: /^View details for / })).toHaveCount(12);
  await choose('Ending month', 'Nov 2025');
  await expect(body.getByRole('button', { name: /^View details for / })).toHaveCount(18);
  expect(await body.evaluate(element => element.clientHeight)).toBeGreaterThan(240);
  expect(await body.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
  expect(await body.locator('.overflow-y-auto').count()).toBe(0);
  await body.getByRole('button', { name: /^View details for / }).first().focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await widget('By Card').screenshot({ path: 'output/playwright/cards-split-many-cards.png' });
  await selectTab('Spending');
  const ticks = widget('Monthly Spending Trend').locator('.recharts-yAxis-tick-labels .recharts-cartesian-axis-tick-value');
  await expect.poll(() => ticks.count()).toBeGreaterThanOrEqual(4);
  expect((await ticks.allTextContents()).every(label => !label.includes('-'))).toBe(true);
  await assertScrollBoundaries();
});
