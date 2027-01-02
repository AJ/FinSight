import { expect, type Page } from '@playwright/test';
import { getReviewSessionTransactions, getTransactionsFromStorage } from '../../utils/storageHelpers';

export const BANK_PDF_POSTINGS = [
  { date: '2025-10-03', description: 'RIVER CAFE MORNING ORDER', amount: 10, type: 'debit' },
  { date: '2025-10-04', description: 'SALARY CREDIT ACME', amount: 200, type: 'credit' },
  { date: '2025-10-05', description: 'MARKET PURCHASE WRAPPED-REF-0525', sourceMarker: 'MARKET PURCHASE', amount: 20, type: 'debit' },
];

export const BANK_CLEAN_ROWS = [
  ['SALARY CREDIT-ACME CORP', 75000, 'credit'], ['AMAZON IN PURCHASE', 1299, 'debit'],
  ['SWIGGY FOOD ORDER', 450, 'debit'], ['ELECTRICITY BILL PAYMENT', 2150, 'debit'],
  ['NETFLIX SUBSCRIPTION', 649, 'debit'], ['NEFT TRANSFER TO SAVINGS ACC', 10000, 'debit'],
  ['REFUND URBAN COMPANY', 304, 'credit'], ['GROCERY STORE PURCHASE', 3200, 'debit'],
  ['IMPS RECEIPT FROM RAHUL', 5000, 'credit'], ['LIC PREMIUM AUTO DEBIT', 15000, 'debit'],
] as const;
export const CC_CLEAN_ROWS = [
  ['AMAZON IN PURCHASE', 1299, 'debit'], ['SWIGGY FOOD DELIVERY', 450, 'debit'],
  ['NETFLIX SUBSCRIPTION', 649, 'debit'], ['URBAN COMPANY LTD SERVICE', 304, 'debit'],
  ['PAYMENT RECEIVED - THANK YOU', 5000, 'credit'], ['INTL TXN - GOOGLE PLAY USD', 35, 'debit'],
  ['CASHBACK EARNED - REWARD CASHBACK', 54.32, 'credit'], ['LATE PAYMENT FEE', 500, 'debit'],
  ['INTEREST CHARGED ON OUTSTANDING', 1200, 'debit'], ['GROCERY STORE PURCHASE', 3200, 'debit'],
] as const;
export const BANK_NOISY_ROWS = [
  ['SALARY CREDIT-ACME CORP',75000,'credit'], ['SALARY CREDIT-ACME CORP',75000,'credit'],
  ['AMAZON IN PURCHASE',1299,'debit'], ['INTL TRANSACTION - STRIPE USD',45.5,'debit'],
  ['Transaction',450,'debit'], ['ELECTRICITY BILL PAYMENT',2150,'debit'], ['ELECTRICITY BILL PAYMENT',2150,'debit'],
  ['NETFLIX SUBSCRIPTION',649,'debit'], ['GBP TRANSACTION - LONDON',25,'debit'],
  ['NEFT TRANSFER TO SAVINGS ACC',10000,'debit'], ['REFUND URBAN COMPANY',304,'credit'], ['REFUND URBAN COMPANY',304,'credit'],
  ['GROCERY STORE PURCHASE',3200,'debit'], ['UNKNOWN ENTRY',500,'credit'], ['IMPS RECEIPT FROM RAHUL',5000,'credit'],
  ['LIC PREMIUM AUTO DEBIT',15000,'debit'], ['REFUND DOUBLE ENTRY',100,'credit'],
] as const;

export async function expectReviewRows(page: Page, expected: readonly (readonly [string, number, string])[], source: string) {
  const rows = await getReviewSessionTransactions(page);
  expect(rows.map(row => [row.description, row.amount, row.type]).sort()).toEqual([...expected].map(row => [...row]).sort());
  expect(rows.every(row => row.sourceType === source)).toBe(true);
  await expect(page.locator('tbody tr')).toHaveCount(expected.length);
}

export async function expectImportDashboard(page: Page) {
  await expect(page).toHaveURL(url => url.pathname === '/' || url.pathname === '/dashboard');
  await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible({ timeout: 15000 });
  expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
}

/** Explicit reviewer decisions for fixture transactions; the real dialog enforces permissions. */
export async function classifyAndConfirm(
  page: Page,
  checkBeforeSave?: (rows: Record<string, unknown>[]) => void,
) {
  const initial = await getReviewSessionTransactions(page);
  const count = initial.length;
  expect(count).toBeGreaterThan(0);
  await expect(page.locator('tbody tr')).toHaveCount(count);
  const decisions = new Map<unknown, { transactionSubType: string; category: string }>();
  for (let index = 0; index < count; index++) {
    const actions = page.locator('tbody tr').nth(index).getByRole('cell').last();
    await actions.getByRole('button').nth(-2).click();
    const dialog = page.getByRole('dialog', { name: 'Edit Transaction', exact: true });
    const direction = await dialog.locator('#edit-type').inputValue();
    const description = (await dialog.locator('#edit-desc').inputValue()).toUpperCase();
    let subtype = direction === 'credit' ? 'income' : 'purchase';
    let category = direction === 'credit' ? 'income' : 'groceries';
    if (description.includes('PAYMENT RECEIVED')) { subtype = 'debt'; category = 'cc_bill_payment'; }
    else if (description.includes('CASHBACK')) { subtype = 'rewards'; category = 'cashback'; }
    else if (description.includes('REFUND')) { subtype = 'refund'; category = 'other'; }
    const subtypeField = dialog.locator('#edit-subtype');
    const categoryField = dialog.locator('#edit-category');
    const decision = { transactionSubType: subtype, category };
    const row = initial[index];
    expect(String(row.description).toUpperCase()).toBe(description);
    decisions.set(row.id, decision);
    if (await subtypeField.inputValue() === subtype && await categoryField.inputValue() === category) {
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    } else {
      await subtypeField.selectOption(subtype);
      await categoryField.selectOption(category);
      const save = dialog.getByRole('button', { name: 'Save', exact: true });
      await expect(save).toBeEnabled();
      await save.click();
    }
    await expect(dialog).toBeHidden();
    await expect.poll(async () => (await getReviewSessionTransactions(page)).find(t => t.id === row.id))
      .toMatchObject(decision);
  }
  const rows = await getReviewSessionTransactions(page);
  checkBeforeSave?.(rows);
  const previous = await getTransactionsFromStorage(page, { allowMissing: true });
  await expect(page.getByRole('button', { name: 'Confirm & Import', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Confirm & Import', exact: true }).click();
  await expectImportDashboard(page);
  const saved = await getTransactionsFromStorage(page);
  expect(saved).toHaveLength(previous.length + rows.length);
  expect(saved.map(row => row.id).sort()).toEqual([...previous, ...rows].map(row => row.id).sort());
  for (const [id, decision] of decisions) expect(saved.find(t => t.id === id)).toMatchObject(decision);
  return saved;
}
