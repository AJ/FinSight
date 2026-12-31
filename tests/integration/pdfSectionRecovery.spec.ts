import { test, expect } from '@playwright/test';
import { jsPDF } from 'jspdf';
import { setupTestContext } from '../e2e/helpers/e2eHelpers';
import { getReviewSessionTransactions } from '../utils/storageHelpers';

test('show only the failed PDF range after splitting and keep confirmation blocked after reload', async ({ page, context }) => {
  await setupTestContext(context);
  const pdf = new jsPDF({ unit: 'pt' });
  pdf.setFontSize(10);
  pdf.text('Synthetic Credit Card Statement - September 2025', 30, 30);
  pdf.text('Statement date: 30 September 2025   Total due: INR 281.50   Minimum due: INR 14.00', 30, 50);
  const print = (cells: string[], y: number) => cells.forEach((v, i) => pdf.text(v, [20, 140, 380][i], y));
  print(['Date', 'Description', 'Amount (INR)'], 80);
  print(['21/09/2025', 'ORCHARD CAFE', '21.50'], 100);
  for (let i = 5; i <= 30; i++) print(['23/09/2025', 'Cafe ' + i, '10.00'], 120 + 18 * (i - 5));

  const calls: Record<string, string>[] = [];
  await page.route('http://localhost:1234/**', async route => {
    const request = route.request();
    if (request.method() === 'GET') return route.fulfill({ json: { data: [] } });
    const headers = request.headers();
    const stage = headers['x-extraction-stage'];
    const reply = (content: string, reason = 'stop') => route.fulfill({ json: {
      choices: [{ message: { role: 'assistant', content }, finish_reason: reason }],
    } });
    if (stage === 'cc_summary') return reply(JSON.stringify({
      statementDate: '2025-09-30', statementPeriodStart: '2025-09-01', statementPeriodEnd: '2025-09-30',
      cardIssuer: 'Synthetic', cardHolder: 'Synthetic', cardLastFour: '1234', totalDue: 281.5, minimumDue: 14,
      creditLimit: 100000, availableCredit: 99718.5, previousBalance: 0,
    }));
    if (stage !== 'cc_transactions') return route.abort();
    calls.push(headers);
    if (calls.length === 1) return reply('{', 'length');
    const row = calls.length === 2
      ? { date: '2025-09-21', description: 'Orchard Cafe', type: 'debit', amount: 21.5, sourceLine: 4 }
      : { date: '2025-09-23', description: 'Cafe 20', type: 'invalid', amount: 10, sourceLine: 20 };
    return reply(JSON.stringify({ transactions: [row] }));
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  await page.locator('#file-upload').setInputFiles({
    name: 'split.pdf', mimeType: 'application/pdf', buffer: Buffer.from(pdf.output('arraybuffer')),
  });
  await page.locator('#cc-statement').click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page).toHaveURL(/\/review/, { timeout: 60_000 });
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    const notice = page.locator('#incomplete-extraction-notice');
    await expect(notice).toContainText('FinSight could not extract all transactions from this statement.');
    await notice.getByText('Show extraction issues (1)').click();
    await expect(notice.locator('li')).toHaveText([
      'Statement lines 14–30: The transaction type could not be identified as a debit or credit.',
    ]);
    await expect(page.getByRole('button', { name: 'Confirm & Import', exact: true })).toBeDisabled();
    expect((await getReviewSessionTransactions(page)).map(row => row.amount)).toEqual([21.5]);
  }
  expect(calls.map(h => h['x-extraction-cause'])).toEqual(['initial', 'output-truncation-split',
    'output-truncation-split', 'validation-retry', 'validation-retry']);
  expect(new Set(calls.map(h => h['x-request-id'])).size).toBe(5);
  for (const child of calls.slice(1)) expect(child['x-extraction-parent']).toBe(calls[0]['x-extraction-work']);
});
