import { test, expect } from '@playwright/test';
import path from 'node:path';
import { jsPDF } from 'jspdf';
import { installLLMBoundary } from '../mocks/browserLlmBoundary';
import { seedLiveLLMSettings, getLiveLLMConfig, getReviewSession } from './helpers/liveTestHelpers';
import { uploadFile } from './helpers/e2eHelpers';
import { getTransactionsFromStorage } from '../utils/storageHelpers';
import { classifyAndConfirm, expectReviewRows } from './helpers/importContracts';
import { bankRow, seedLedger } from './helpers/uiFixtures';
import { makeTransaction } from '../unit/factories';
import { Category, CategorizedBy, SourceType } from '@/types';

test.beforeEach(async ({ context }) => {
  await seedLiveLLMSettings(context, { url: getLiveLLMConfig().url || 'http://localhost:1234' });
});

test('legacy malformed identities cannot crash Dashboard or any Credit Cards tab and storage is preserved', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const cards = ['one', 'two'].map(id => ({ id, fileName: 'old.pdf', parseDate: '2025-11-30',
    cardIssuer: { name: 'Malformed issuer' }, cardLastFour: 1234, cardHolder: {},
    statementDate: '2025-11-30', statementPeriod: { start: '2025-11-01', end: '2025-11-30' },
    paymentDueDate: '2025-12-20', totalDue: 100, minimumDue: 10, creditLimit: 1000, availableCredit: 900,
    previousBalance: 0, paymentsReceived: 0, purchasesAndCharges: 100, cashbackEarned: 0, isPaid: false, apr: 0,
    rewardPoints: { openingBalance: 0, earned: 1, redeemed: 0, expired: 0, closingBalance: 1 } }));
  const cardStorage = JSON.stringify({ state: { statements: cards }, version: 0 });
  const bankTransaction = makeTransaction({ sourceType: SourceType.Bank, date: new Date(2025, 10, 30), amount: 100,
    transactionSubType: 'purchase', category: Category.fromId('groceries'), categorizedBy: CategorizedBy.Manual, reviewReasons: [] });
  const bankStorage = JSON.stringify({ state: { transactions: [bankTransaction.toJSON()], bankSummaries: [{ id: 'bank',
    accountNumber: 1234, bankName: {}, openingBalance: 1100, closingBalance: 1000, statementDate: '2025-11-30' }] }, version: 4 });
  // Seed once. Navigation must never recreate a record deleted by the app.
  await page.goto('/');
  await page.evaluate(({ bank, card }) => {
    localStorage.setItem('transaction-storage', bank);
    localStorage.setItem('credit-card-storage', card);
  }, { bank: bankStorage, card: cardStorage });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible();
  await expect(page.getByText('Identity unavailable', { exact: true }).first()).toBeVisible();
  await page.goto('/credit-cards');
  const cardList = page.getByRole('region', { name: 'Your cards list', exact: true });
  await expect(cardList.getByText('Identity unavailable', { exact: true })).toHaveCount(4); // Two issuers and two holders.
  await expect(cardList.getByText(/●●●● Identity unavailable/)).toHaveCount(2); // Two masked-number labels.
  await expect(page.getByText(/Combined total unavailable\. Some saved statements have invalid card identification/).first()).toBeVisible();
  for (const name of ['Spending', 'Statements & Charges', 'AI Insights', 'Rewards', 'Repayment Strategy']) {
    await page.getByRole('tab', { name, exact: true }).click();
    await expect(page.getByRole('tab', { name, exact: true })).toHaveAttribute('aria-selected', 'true');
    if (name === 'Repayment Strategy') {
      await page.getByLabel('Monthly payment budget', { exact: true }).fill('50');
      await expect(page.getByText(/Repayment estimate unavailable — some saved statements have invalid card identification/)).toBeVisible();
      await expect(page.getByText('Payment breakdown', { exact: false })).toHaveCount(0);
    }
  }
  await page.reload();
  await expect(page.getByRole('tab', { name: 'Cards', exact: true })).toBeVisible();
  expect(errors).toEqual([]);
  expect(await page.evaluate(() => localStorage.getItem('credit-card-storage'))).toBe(cardStorage);
  expect(await page.evaluate(() => localStorage.getItem('transaction-storage'))).toBe(bankStorage);
});

for (const source of ['bank', 'credit_card'] as const) {
  test(`${source}: a restored malformed summary cannot be confirmed or partially saved`, async ({ context, page }) => {
    await seedLedger(context, [bankRow({ id: 'prior-summary-validation-row', description: 'Earlier saved posting' })]);
    const row = makeTransaction({ sourceType: source === 'bank' ? SourceType.Bank : SourceType.CreditCard,
      transactionSubType: 'purchase', category: Category.fromId('groceries'), categorizedBy: CategorizedBy.Manual, reviewReasons: [] });
    const summary = source === 'bank' ? { accountNumber: 1234, closingBalance: 100 }
      : { cardIssuer: { name: 'Malformed' }, cardLastFour: '0001', totalDue: 100 };
    const staged = JSON.stringify({ transactions: [row.toJSON()], originalCategoryIds: { [row.id]: 'groceries' },
      currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      format: 'pdf', statementType: source, fileName: 'old-review.pdf', parseDate: new Date().toISOString(),
      statementSummary: summary, warnings: [], dateNoticeHidden: false });
    await page.goto('/');
    await page.evaluate(value => sessionStorage.setItem('review-session-v1', value), staged);
    await page.goto('/review');
    const storedImportState = () => page.evaluate(() => ({
      transactions: localStorage.getItem('transaction-storage'),
      statements: localStorage.getItem('credit-card-storage'),
      merchantRules: localStorage.getItem('merchant-rule-storage'),
      review: sessionStorage.getItem('review-session-v1'),
    }));
    const initial = await storedImportState();
    expect((await getTransactionsFromStorage(page)).map(row => row.id)).toEqual(['prior-summary-validation-row']);
    const confirm = page.getByRole('button', { name: 'Confirm & Import', exact: true });
    await expect(confirm).toBeEnabled();
    await confirm.click();
    await expect(page.getByText(source === 'bank' ? /summary.accountNumber must be text or null/ : /summary.cardIssuer must be text or null/)).toBeVisible();
    await expect(page).toHaveURL(/\/review$/);
    expect(await storedImportState()).toEqual(initial);
    await page.reload();
    await expect(confirm).toBeEnabled();
    expect(await storedImportState()).toEqual(initial);
  });
}

test('Dashboard dates the saved balance by its printed date after reload', async ({ page }, testInfo) => {
  const file = testInfo.outputPath('dated-balance.pdf');
  const pdf = new jsPDF();
  pdf.setFontSize(10);
  pdf.text(['Example Bank Statement', 'Account 12345678', 'Currency INR',
    'Statement date 02/11/2025', 'Period 01/10/2025 to 31/10/2025',
    'Opening balance 100.00', 'Closing balance 75.00 as of 30/10/2025',
    'Date     Description     Debit', '20/10/2025 CITY CAFE 25.00'], 12, 15);
  pdf.save(file);
  await installLLMBoundary(page, (stage, prompt) => {
    if (stage === 'summary') return JSON.stringify({
      bankName: 'Example Bank', accountNumber: '12345678', statementDate: '2025-11-02',
      statementPeriodStart: '2025-10-01', statementPeriodEnd: '2025-10-31',
      openingBalance: 100, closingBalance: 75, closingBalanceDate: '2025-10-30',
    });
    if (stage === 'transactions') {
      const line = prompt.match(/^(\d+)\|\|.*CITY CAFE/m);
      // Smaller contexts can send the account headings separately from the purchase.
      if (!line) {
        const rows = prompt.split('\n').filter(row => /^\d+\|\|/.test(row));
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.join('\n')).not.toContain('20/10/2025');
        return JSON.stringify({ transactions: [] });
      }
      return JSON.stringify({ transactions: [{ date: '2025-10-20', sourceDateText: '20/10/2025',
        description: 'CITY CAFE', amount: 25, type: 'debit', sourceLine: Number(line[1]) }] });
    }
    if (stage !== 'categorization') throw new Error(stage);
    const ids = [...prompt.matchAll(/"id"\s*:\s*"([^"]+)"/g)];
    return JSON.stringify(Object.fromEntries(ids.map(m => [m[1], { classificationStatus: 'resolved',
      transactionSubType: 'purchase', category: 'groceries', confidence: 0.96 }])));
  });
  await page.goto('/');
  await uploadFile(page, file, { statementType: 'bank' });
  await page.waitForURL('**/review');
  await expectReviewRows(page, [['CITY CAFE', 25, 'debit']], 'bank');
  await expect(page.getByText('Extraction incomplete', { exact: true })).toHaveCount(0);
  expect((await getReviewSession(page))?.statementSummary).toMatchObject({ closingBalanceDate: '2025-10-30' });
  await classifyAndConfirm(page);
  await page.reload();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('transaction-storage') || '{}').state?.bankSummaries);
  expect(saved).toMatchObject([{ statementDate: '2025-11-02', statementPeriodEnd: '2025-10-31',
    closingBalanceDate: '2025-10-30', closingBalance: 75 }]);
  await page.getByRole('button', { name: 'Bank balance details' }).hover();
  await expect(page.getByRole('tooltip')).toContainText('Reported closing-balance date: 30 Oct 2025');
});

test('real local-model PDF summary and reviewed transactions save with checked identity', async ({ page }) => {
  test.setTimeout(180000);
  const successfulStages: string[] = [];
  page.on('response', response => {
    const request = response.request();
    if (request.method() === 'POST' && response.url().endsWith('/v1/chat/completions') && response.status() === 200) {
      successfulStages.push(request.headers()['x-extraction-stage']);
    }
  });
  await page.goto('/');
  await uploadFile(page, path.resolve('tests/fixtures/import-bank-statement.pdf'), { statementType: 'bank' });
  await page.waitForURL('**/review', { timeout: 300000 });
  await expectReviewRows(page, [
    ['RIVER CAFE MORNING ORDER', 10, 'debit'], ['SALARY CREDIT ACME', 200, 'credit'],
    ['MARKET PURCHASE WRAPPED-REF-0525', 20, 'debit'],
  ], 'bank');
  const session = await getReviewSession(page);
  const expectedDates = await page.evaluate(() =>
    [3, 4, 5].map(day => new Date(2025, 9, day).toISOString()));
  expect(session?.transactions.map(row => row.date)).toEqual(expectedDates);
  const bankName = session?.statementSummary?.bankName ?? null;
  // The printed heading has no dedicated bank identity field.
  expect([null, 'Example Bank']).toContain(bankName);
  expect(successfulStages).toEqual(expect.arrayContaining(['bank_summary', 'bank_transactions']));
  const saved = await classifyAndConfirm(page);
  await page.reload();
  expect(await getTransactionsFromStorage(page)).toEqual(saved);
  const summaries: unknown = await page.evaluate(() => JSON.parse(localStorage.getItem('transaction-storage') || '{}').state?.bankSummaries);
  expect(Array.isArray(summaries)).toBe(true);
  if (!Array.isArray(summaries) || summaries.length !== 1) throw new Error('Expected one saved bank summary');
  expect(summaries[0]).toMatchObject({
    bankName, accountNumber: null, openingBalance: 1000, closingBalance: 1170,
    statementDate: '2025-10-31', lastTransactionDate: expectedDates[2],
  });
});
