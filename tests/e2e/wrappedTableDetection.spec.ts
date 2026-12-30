import { test, expect, type Page } from '@playwright/test';
import { jsPDF } from 'jspdf';
import { uploadFile, setupTestContext } from '@tests/e2e/helpers/e2eHelpers';
import { getReviewSessionTransactions, clearAllStorage } from '@tests/utils/storageHelpers';
import path from 'node:path';

const wrappedPdf = path.resolve(__dirname, '../fixtures/cc_wrapped.pdf');
// The fixture uses MM/DD with a constant April month and days through 28.
// Each page has a title, header and 30 postings. Three lines mark the break.
const postings = Array.from({ length: 60 }, (_, index) => {
  const n = index + 1;
  const day = String(n % 28 + 1).padStart(2, '0');
  const description = `SYNTHETIC MERCHANT ${n} GURUGRAM IN REF ${1000 + n} VT25278007500000000${String(n).padStart(4, '0')})`;
  const amount = 100 + n + 0.35;
  const sourceLine = n + (n <= 30 ? 2 : 7);
  const cells = [`04/${day}/2025 00:00`, n % 5 === 0 ? 'EMI' : '', description, '+' + n, amount.toFixed(2)];
  return {
    line: sourceLine + '||' + cells.map((text, i) => `[${i + 1}] "${text}"`).join('||'),
    transaction: { date: '2025-04-' + day, description, amount, sourceLine, type: 'debit', confidence: 0.99 },
  };
});

interface Dispatch {
  work: string;
  parent?: string;
  cause: string;
  start: number;
  end: number;
  lines: string[];
}

async function controlProvider(page: Page, truncate: boolean) {
  const calls: Dispatch[] = [];
  await page.route(/\/v1\/(chat\/completions|models)/, async route => {
    const request = route.request();
    if (request.url().endsWith('/models')) return route.fulfill({ json: { data: [] } });
    const prompt = request.postDataJSON().messages.map((m: { content: string }) => m.content).join('\n');
    let content: string;
    let finish = 'stop';
    if (prompt.includes('extract ALL individual transactions')) {
      const h = request.headers();
      const lines: string[] = prompt.split('\n').filter((line: string) => /^\d+\|\|/.test(line));
      calls.push({
        work: h['x-extraction-work'], parent: h['x-extraction-parent'], cause: h['x-extraction-cause'],
        start: Number(h['x-source-start-line']), end: Number(h['x-source-end-line']), lines,
      });
      if (truncate && calls.length === 1) {
        finish = 'length';
        content = '{"transactions":[{"date":"2025-04-02"';
      } else {
        // Never manufacture a missing source row. Assert the complete contents separately.
        const transactions = postings.filter(({ transaction }) =>
          lines.some(line => line.startsWith(transaction.sourceLine + '||'))).map(p => p.transaction);
        content = JSON.stringify({ transactions });
      }
    } else if (prompt.includes('extract ONLY summary-level fields')) {
      content = JSON.stringify({
        statementDate: '2025-04-30', statementPeriodStart: '2025-04-01', statementPeriodEnd: '2025-04-30',
        cardIssuer: 'SYNTHETIC', cardHolder: 'SYNTHETIC', totalDue: 7851, minimumDue: 400,
        creditLimit: 100000, availableCredit: 92149, previousBalance: 0,
      });
    } else {
      // Exercise the application's fallback for unavailable categorization.
      return route.abort('failed');
    }
    await route.fulfill({ json: { choices: [{ message: { role: 'assistant', content }, finish_reason: finish }] } });
  });
  return calls;
}

for (const truncate of [false, true]) {
  test(truncate ? 'recover both halves of the wrapped PDF after output truncation' :
    'preserve all 60 wrapped PDF transactions and 12 badges through Review', async ({ page, context }) => {
    test.setTimeout(120_000);
    await clearAllStorage(context);
    await setupTestContext(context);
    const calls = await controlProvider(page, truncate);
    await page.goto('/');
    await uploadFile(page, wrappedPdf, { statementType: 'credit_card' });
    await expect(page).toHaveURL(/\/review/, { timeout: 75_000 });
    const [initial, ...children] = calls;
    expect(initial).toMatchObject({ start: 1, end: 67, cause: 'initial' });
    expect(initial.lines).toContain('2||[1] "DATE & TIME"||[2] ""||[3] "TRANSACTION DESCRIPTION"||[4] "REWARDS"||[5] "AMOUNT (INR)"');
    expect(initial.lines.filter(line => line.includes('SYNTHETIC MERCHANT'))).toEqual(postings.map(p => p.line));
    if (truncate) {
      expect(initial.work).toBeTruthy();
      expect(children).toHaveLength(2);
      const [left, right] = children;
      expect(left.start).toBe(initial.start);
      expect(right.end).toBe(initial.end);
      expect(right.start).toBeGreaterThan(left.start);
      expect(right.start).toBeLessThanOrEqual(left.end + 1);
      expect(left.end).toBeLessThan(right.end);
      expect(new Set(calls.map(c => c.work)).size).toBe(3);
      for (const child of children) {
        expect(child).toMatchObject({ parent: initial.work, cause: 'output-truncation-split' });
        const expected = postings.filter(({ transaction: t }) => t.sourceLine >= child.start && t.sourceLine <= child.end);
        expect(expected.length).toBeGreaterThan(0);
        expect(child.lines.filter(line => line.includes('SYNTHETIC MERCHANT'))).toEqual(expected.map(p => p.line));
      }
    } else expect(children).toHaveLength(0);

    const rows = await getReviewSessionTransactions(page);
    expect(rows).toHaveLength(60);
    for (const { transaction: t } of postings) {
      const row = rows.find(r => r.sourceLine === t.sourceLine);
      expect(row).toMatchObject({ description: t.description, amount: t.amount, type: t.type, sourceType: 'credit_card' });
      const date = new Date(String(row?.date));
      expect([date.getFullYear(), date.getMonth() + 1, date.getDate()]).toEqual(t.date.split('-').map(Number));
    }
    await expect(page.getByText('Extraction incomplete', { exact: true })).toHaveCount(0);
  });
}

test('read actual PDF pages and preserve each purchase through live local extraction', async ({ page, context }) => {
  test.skip(!process.env.LIVE_LLM_MODEL || process.env.LIVE_LLM_URL !== 'http://localhost:1234', 'Requires local LM Studio');
  test.setTimeout(600_000);
  await setupTestContext(context);
  await page.addInitScript(model => {
    localStorage.setItem('settings-storage', JSON.stringify({ state: {
      llmProvider: 'lmstudio', llmServerUrl: 'http://localhost:1234', llmModel: model,
    }, version: 1 }));
  }, process.env.LIVE_LLM_MODEL);
  const pdf = new jsPDF({ unit: 'pt' });
  pdf.setFontSize(10);
  pdf.text('Synthetic Bank Credit Card Statement - April 2025', 30, 30);
  pdf.text('Statement date: 30 April 2025   Total due: INR 300.50   Minimum due: INR 15.00', 30, 50);
  pdf.addPage();
  pdf.text('Purchases in INR', 30, 30);
  const print = (cells: string[], y: number) => cells.forEach((value, i) => pdf.text(value, [30, 150, 400][i], y));
  print(['Date', 'Description', 'Amount'], 60);
  print(['17/04/2025', 'ORCHARD CAFE', '250'], 80);
  print(['19/04/2025', 'HILLSIDE BOOKS', '50.50'], 100);
  const requests: string[] = [];
  page.on('request', request => {
    if (request.headers()['x-extraction-stage'] === 'cc_transactions') {
      requests.push(request.postDataJSON().messages.map((m: { content: string }) => m.content).join('\n'));
    }
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  await page.locator('#file-upload').setInputFiles({
    name: 'synthetic-purchases.pdf', mimeType: 'application/pdf', buffer: Buffer.from(pdf.output('arraybuffer')),
  });
  await page.locator('#cc-statement').click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page).toHaveURL(/\/review/, { timeout: 550_000 });
  const input = requests.join('\n');
  expect(input).toMatch(/--- PAGE BREAK ---[\s\S]*Purchases in INR/);
  expect(input).toContain('[1] "17/04/2025"||[2] "ORCHARD CAFE"||[3] "250"');
  const rows = await getReviewSessionTransactions(page);
  expect(rows).toHaveLength(2);
  for (const [merchant, amount, day] of [['ORCHARD CAFE', 250, 17], ['HILLSIDE BOOKS', 50.50, 19]] as const) {
    const row = rows.find(r => r.description === merchant);
    expect(row).toMatchObject({ amount, type: 'debit', sourceType: 'credit_card' });
    const date = new Date(String(row?.date));
    expect([date.getFullYear(), date.getMonth(), date.getDate()]).toEqual([2025, 3, day]);
  }
});
