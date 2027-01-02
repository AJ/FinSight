import { test, expect, type Page } from '@playwright/test';
import { jsPDF } from 'jspdf';
import fs from 'node:fs/promises';
import { uploadFile } from './helpers/e2eHelpers';
import { getLiveLLMConfig, seedLiveLLMSettings, getReviewSession } from './helpers/liveTestHelpers';
import { extractionStage, requestPrompt } from '../mocks/llmProtocol';
import { classifyAndConfirm, expectReviewRows } from './helpers/importContracts';

async function statementFile(file: string, withCharges = false) {
  const pdf = new jsPDF();
  pdf.setFontSize(10);
  const lines = ['Example Bank Credit Card Statement', 'Card ending 0001   Cardholder: TEST USER',
    'Statement date: 30 November 2025', 'Statement period: 1 November 2025 to 30 November 2025',
    'Payment due date: 20 December 2025', 'Previous balance: 0.00   Payments received: 0.00',
    'Purchases and charges: 100.00   Total due: 100.00', 'Minimum due: 10.00   Credit limit: 1000.00',
    'Date                 Transaction Description                         Amount INR',
    '10/11/2025      GROCERY PURCHASE                                100.00',
    'Reward Points Summary', 'Opening points: 1000', 'Points earned: 200', 'Points redeemed: 0',
    'Closing points: 1150', 'Adjusted/Lapsed: 50', 'Cashback earned this statement period: INR 12.50',
    'Points expiring in 30 days: 100', 'Points expiring within 60 days: 200'];
  if (withCharges) {
    lines[6] = 'Purchases: 75.00   Total due: 100.00   Finance charges: 25.00';
    lines[9] = '10/11/2025      GROCERY PURCHASE                                 75.00';
    lines.splice(10, 0, '15/11/2025      FINANCE CHARGE                                     25.00');
  }
  lines.forEach((line, index) => pdf.text(line, 15, 15 + index * 8));
  await fs.writeFile(file, Buffer.from(pdf.output('arraybuffer')));
}

async function classifyAndSave(page: Page) {
  await classifyAndConfirm(page);
  await page.reload();
  return page.evaluate(() => {
    const storage: unknown = JSON.parse(localStorage.getItem('credit-card-storage') || '{}');
    if (!storage || typeof storage !== 'object' || !('state' in storage)) throw new Error('Expected saved card store');
    const state = storage.state;
    if (!state || typeof state !== 'object' || !('statements' in state) || !Array.isArray(state.statements)) throw new Error('Expected statements');
    return state.statements;
  });
}

test.beforeEach(async ({ context }) => {
  await seedLiveLLMSettings(context, { url: getLiveLLMConfig().url || 'http://localhost:1234' });
});

for (const mode of ['conflict', 'malformed', 'conflict with invalid card digits'] as const) {
  test(`${mode}: rewards warning survives reload, permits import and preserves safe saved values`, async ({ context, page }, testInfo) => {
    const withCharges = mode === 'conflict';
    const invalidDigits = mode === 'conflict with invalid card digits';
    const conflict = mode !== 'malformed';
    let summaryCalls = 0;
    let rewardsCalls = 0;
    await context.route('**/v1/chat/completions', async route => {
      const prompt = requestPrompt(route.request().postDataJSON());
      const stage = extractionStage(prompt);
      let value: unknown;
      if (stage === 'summary') {
        summaryCalls++;
        value = { cardIssuer: 'Example Bank', cardLastFour: invalidDigits ? 'B-1234' : '0001', statementDate: '2025-11-30',
          previousBalance: 0, purchasesAndCharges: withCharges ? 75 : 100, paymentsReceived: 0, totalDue: 100,
          ...(withCharges && { financeCharges: 25 }),
          cashbackEarned: 5, rewardPoints: { opening: 1000, earned: 100, redeemed: 0, closing: 1100 } };
      } else if (stage === 'transactions') value = { transactions: [
        { date: '2025-11-10', description: 'GROCERY PURCHASE', amount: withCharges ? 75 : 100, type: 'debit', sourceLine: 10 },
        ...(withCharges ? [{ date: '2025-11-15', description: 'FINANCE CHARGE', amount: 25, type: 'debit', sourceLine: 11 }] : []),
      ] };
      else if (stage === 'rewards') {
        rewardsCalls++;
        value = conflict ? { cashback: 12.5, rewardPoints: { opening: 1000, earned: 200, redeemed: 0, closing: 1200 } }
          : { cashback: 'invalid', rewardPoints: 'invalid' };
      } else if (stage === 'categorization') {
        const rows: unknown = JSON.parse(prompt.split('Categorize these transactions:')[1].split('Return a JSON object keyed')[0]);
        if (!Array.isArray(rows) || !rows.length) throw new Error('No transactions to classify');
        value = Object.fromEntries(rows.map((row: unknown) => {
          if (!row || typeof row !== 'object' || !('id' in row) || typeof row.id !== 'string') throw new Error('Missing ID');
          return [row.id, 'description' in row && row.description === 'FINANCE CHARGE'
            ? { classificationStatus: 'unresolved', reason: 'Charge components unknown' }
            : { classificationStatus: 'resolved', transactionSubType: 'purchase', category: 'groceries', confidence: 0.99 }];
        }));
      }
      else throw new Error(`Unexpected test stage: ${stage}`);
      await route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify(value) }, finish_reason: 'stop' }] }) });
    });
    const file = testInfo.outputPath('rewards.pdf');
    await statementFile(file, withCharges);
    await page.goto('/');
    await uploadFile(page, file, { statementType: 'credit_card' });
    await page.waitForURL('**/review', { timeout: 120000 });
    await expect(page.getByText('Rewards extraction', { exact: true })).toBeVisible();
    await expect(page.getByText('Extraction incomplete', { exact: true })).toHaveCount(0);
    if (conflict) await expect(page.getByText(/separate rewards extraction values were used/)).toBeVisible();
    expect(summaryCalls).toBe(invalidDigits ? 3 : 1);
    const warning = page.getByText('Card identification incomplete', { exact: true });
    await expect(warning).toHaveCount(invalidDigits ? 1 : 0);
    if (invalidDigits) {
      await expect(page.getByText(/The last four digits of the credit card could not be extracted reliably/)).toBeVisible();
      expect((await getReviewSession(page))?.statementSummary).toMatchObject({ cardLastFour: null });
      await expectReviewRows(page, [['GROCERY PURCHASE', 100, 'debit']], 'credit_card');
    }
    await page.reload();
    await expect(page.getByText('Rewards extraction', { exact: true })).toBeVisible();
    const recheck = page.getByRole('button', { name: 'Recheck totals', exact: true });
    await expect(recheck).toBeVisible();
    await recheck.click();
    await expect(page.getByText('Rewards extraction', { exact: true })).toBeVisible();
    if (invalidDigits) await expect(warning).toBeVisible();
    if (withCharges) {
      const session = await getReviewSession(page);
      expect(session?.statementSummary).toMatchObject({ financeCharges: 25, interestCharged: null });
      expect(session).toMatchObject({ verificationReport: { ccAggregate: {
        transactionSums: { passed: true, statementDebits: 100, totalDebits: 100 },
      } } });
    }
    const saved = await classifyAndSave(page);
    if (withCharges) expect(saved[0]).toMatchObject({ financeCharges: 25, interestCharged: null });
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ cardIssuer: 'Example Bank', cardLastFour: invalidDigits ? '' : '0001',
      totalDue: 100, cashbackEarned: conflict ? 12.5 : 5,
      rewardPoints: { earned: conflict ? 200 : 100, closingBalance: conflict ? 1200 : 1100 } });
    expect(await page.evaluate(() => localStorage.getItem('transaction-storage'))).not.toContain('B-1234');
    expect(rewardsCalls).toBe(conflict ? 1 : 3);
  });
}

test('real local model rewards reach review and saved statement unchanged', async ({ page }, testInfo) => {
  test.setTimeout(180000);
  const statuses: number[] = [];
  const exchanges: unknown[] = [];
  const pending: Promise<void>[] = [];
  page.on('response', response => {
    if (response.request().method() === 'POST' && response.url().endsWith('/v1/chat/completions')) {
      statuses.push(response.status());
      pending.push(response.json().then(reply => {
        exchanges.push({ request: response.request().postDataJSON(), response: reply });
      }).catch(error => { exchanges.push({ responseReadError: String(error) }); }));
    }
  });
  const file = testInfo.outputPath('live-rewards.pdf');
  await statementFile(file);
  await page.goto('/');
  await uploadFile(page, file, { statementType: 'credit_card' });
  await page.waitForURL('**/review', { timeout: 300000 });
  const session = await getReviewSession(page);
  await Promise.all(pending);
  // Only synthetic PDF data: retain actual prompt/response evidence before assertions.
  await testInfo.attach('live-exchanges', { body: JSON.stringify({ exchanges,
    warnings: session && 'warnings' in session ? session.warnings : undefined }, null, 2), contentType: 'application/json' });
  await expectReviewRows(page, [['GROCERY PURCHASE', 100, 'debit']], 'credit_card');
  expect(session?.statementSummary).toMatchObject({ cashbackEarned: 12.5,
    rewardPoints: { opening: 1000, earned: 200, redeemed: 0, closing: 1150,
      changes: [{ label: 'Adjusted/Lapsed', points: 50 }],
      expiry: [expect.objectContaining({ days: 30, points: 100, date: null, basis: 'in' }),
        expect.objectContaining({ days: 60, points: 200, date: null, basis: 'within' })] } });
  expect(statuses.filter(status => status === 200).length).toBeGreaterThanOrEqual(3);
  const saved = await classifyAndSave(page);
  expect(saved[0]).toMatchObject({ cashbackEarned: 12.5,
    rewardPoints: { openingBalance: 1000, earned: 200, redeemed: 0, closingBalance: 1150,
      changes: [{ label: 'Adjusted/Lapsed', points: 50 }],
      expiry: [expect.objectContaining({ days: 30, points: 100 }), expect.objectContaining({ days: 60, points: 200 })] } });
});
