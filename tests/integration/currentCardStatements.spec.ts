import { expect, test } from '@playwright/test';
import { setupTestContext } from '../e2e/helpers/e2eHelpers';
import { cardRow, cardStatement, seedLedger } from '../e2e/helpers/uiFixtures';

test.beforeEach(async ({ context }) => setupTestContext(context));

test('zero balance never displaces a positive bill and does not manufacture a paid record', async ({ context, page }) => {
  await page.clock.setFixedTime(new Date('2026-10-26T06:30:00Z'));
  await seedLedger(context, [cardRow()], [
    { ...cardStatement, id: 'zero', totalDue: 0, minimumDue: 0, isPaid: false,
      statementDate: new Date('2026-10-20'), paymentDueDate: new Date('2026-10-25') },
    { ...cardStatement, id: 'owed', cardLastFour: '5678', totalDue: 1200, isPaid: false,
      statementDate: new Date('2026-10-20'), paymentDueDate: new Date('2026-10-28') },
  ]);
  await page.goto('/credit-cards');
  const due = page.locator('[data-slot="card"]').filter({ has: page.getByText('Next Payment Due', { exact: true }) });
  await expect(due).toContainText('₹1,200');
  const cards = page.getByRole('region', { name: 'Your Cards', exact: true });
  await expect(cards.getByText('No balance due', { exact: true })).toBeVisible();
  await expect(cards.getByText(/payment not confirmed/)).toHaveCount(0);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('credit-card-storage')!).state.statements);
  expect(saved.find((s: { id: string }) => s.id === 'zero')).toMatchObject({ totalDue: 0, isPaid: false });
});

for (const sample of [
  { apr: undefined, expected: '40.8% p.a. (assumed)' },
  { apr: 0, expected: '0.0% p.a.' },
  { apr: 0.12, expected: '12.0% p.a.' },
]) test(`APR identifies its source: ${sample.expected}`, async ({ context, page }) => {
  await seedLedger(context, [cardRow()], [{ ...cardStatement, cardIssuer: 'HDFC Bank', apr: sample.apr }]);
  await page.goto('/credit-cards');
  await page.getByRole('button', { name: `Show details for HDFC Bank ${cardStatement.cardLastFour}` }).click();
  const cards = page.getByRole('region', { name: 'Your Cards', exact: true });
  await expect(cards.getByText(sample.expected, { exact: true })).toBeVisible();
  if (sample.apr !== undefined) await expect(cards.getByText(/assumed/)).toHaveCount(0);
});

test('due dates advance at midnight and after foreground resume without changing saved statements', async ({ context, page }) => {
  await page.clock.install({ time: new Date('2026-10-26T23:59:00+05:30') });
  await seedLedger(context, [cardRow()], [{ ...cardStatement, totalDue: 1200, isPaid: false,
    statementDate: new Date('2026-10-20'), paymentDueDate: new Date('2026-10-27') }]);
  await page.goto('/credit-cards');
  const due = page.locator('[data-slot="card"]').filter({ has: page.getByText('Next Payment Due', { exact: true }) });
  await expect(due).toContainText('Tomorrow');
  const before = await page.evaluate(() => localStorage.getItem('credit-card-storage'));
  await page.clock.fastForward(120000);
  await expect(due).toContainText('Today');
  await expect(page.getByRole('region', { name: 'Your Cards', exact: true })).toContainText('Today');
  await page.clock.setSystemTime(new Date('2026-10-29T12:00:00+05:30'));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(due.getByText('Oct 27 · Due date passed', { exact: true })).toBeVisible();
  await expect(due.getByText('Payment not confirmed', { exact: true })).toBeVisible();
  await expect(due.locator('[data-slot="badge"]')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('credit-card-storage'))).toBe(before);
});

test('the card, reminder and repayment estimate agree and Mark Paid changes only the eligible statement', async ({ context, page }) => {
  await page.clock.setFixedTime(new Date('2026-10-26T06:30:00Z'));
  await seedLedger(context, [], [
    { ...cardStatement, id: 'oct', statementDate: new Date('2026-10-20'), totalDue: 1200,
      statementPeriod: { start: new Date('2026-09-21'), end: new Date('2026-10-20') },
      paymentDueDate: new Date('2026-10-28') },
    { ...cardStatement, id: 'nov', statementDate: new Date('2026-11-20'), totalDue: 9000,
      statementPeriod: { start: new Date('2026-10-21'), end: new Date('2026-11-20') },
      paymentDueDate: new Date('2026-11-28') },
  ]);
  await page.goto('/credit-cards');
  const cards = page.getByRole('region', { name: 'Your Cards', exact: true });
  const reminder = page.locator('[data-slot="card"]').filter({ has: page.getByText('Next Payment Due', { exact: true }) });
  await expect(reminder).toContainText('₹1,200');
  await expect(cards).toContainText('₹1,200');
  await page.getByRole('tab', { name: 'Repayment Strategy' }).click();
  await expect(page.getByRole('tabpanel')).toContainText('Recorded balance ₹1,200');
  await page.getByRole('tab', { name: 'Cards', exact: true }).click();
  await cards.getByRole('button', { name: 'Mark Paid' }).click();
  await page.reload();
  await expect(cards.getByText('Paid', { exact: true })).toBeVisible();
  await expect(reminder).not.toContainText('All caught up!');
  const paid = await page.evaluate(() => JSON.parse(localStorage.getItem('credit-card-storage')!).state.statements);
  expect(paid).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'oct', isPaid: true, paidAmount: 1200 }),
    expect.objectContaining({ id: 'nov', isPaid: false }),
  ]));
  await page.getByRole('tab', { name: 'Statements & Charges' }).click();
  await page.getByRole('button', { name: /HDFC.*1234/ }).first().click();
  await expect(page.getByRole('tabpanel')).toContainText('₹9,000');
});

test('expanded details use the displayed identity and label cashback when no closing points were reported', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('credit-card-storage', JSON.stringify({ version: 0, state: { statements: [{
      id: 'legacy', cardIssuer: 'Example', cardLastFour: 5678, fileName: 'legacy.pdf',
      statementDate: '2025-11-30', statementPeriod: { start: '2025-11-01', end: '2025-11-30' },
      totalDue: 100, minimumDue: 10, paymentDueDate: '2025-12-20', isPaid: false,
      cashbackEarned: 75, rewardPoints: { earned: 25, closingBalance: null },
    }] } }));
  });
  await page.goto('/credit-cards');
  const cards = page.getByRole('region', { name: 'Your Cards', exact: true });
  await expect(cards).toContainText('Identity unavailable');
  await cards.getByRole('button', { name: 'Show details for Example Identity unavailable' }).click({ timeout: 5000 });
  await expect(cards.getByRole('button', { name: 'Hide details for Example Identity unavailable' })).toBeVisible();
  await expect(cards.getByText('Cashback', { exact: true }).locator('..')).toContainText('₹75');
});
