import { expect, test } from '@playwright/test';
import { jsPDF } from 'jspdf';
import { setupTestContext } from '@tests/e2e/helpers/e2eHelpers';
import { getReviewSessionTransactions } from '@tests/utils/storageHelpers';
import { requestPrompt } from '@tests/mocks/llmProtocol';

for (const scenario of ['recovered', 'padded narration', 'amount in description', 'missing', 'wrong amount'] as const) {
  test('PDF omission after retry and Review reload: ' + scenario, async ({ page, context }) => {
    test.setTimeout(120_000);
    await setupTestContext(context);
    const pdf = new jsPDF({ unit: 'pt' });
    pdf.setFontSize(10);
    pdf.text('Synthetic Credit Card Statement September 2025', 30, 30);
    pdf.text('Statement date: 30 September 2025   Total due: INR 72.00   Minimum due: INR 4.00', 30, 50);
    // One layout keeps the columns separate. In the other, the PDF reader
    // puts the last purchase in one cell followed by empty padding.
    const padded = scenario === 'padded narration' || scenario === 'amount in description';
    const print = (cells: string[], y: number) =>
      cells.forEach((value, i) => pdf.text(value, [20, 140, 380][i], y));
    print(['Date', 'Description', 'Amount (INR)'], 80);
    print(['21/09/2025', 'ORCHARD CAFE', '21.50'], 100);
    if (padded) pdf.text('22/09/2025 HILLSIDE BOOKS 50.50', 30, 120);
    else print(['22/09/2025', 'HILLSIDE BOOKS', '50.50'], 120);

    const requests: string[] = [];
    await page.route('http://localhost:1234/**', async route => {
      const request = route.request();
      if (request.method() === 'GET') return route.fulfill({ json: { data: [] } });
      const stage = request.headers()['x-extraction-stage'];
      const prompt = requestPrompt(request.postDataJSON());
      let content;
      if (stage === 'cc_summary') {
        content = { statementDate: '2025-09-30', statementPeriodStart: '2025-09-01',
          statementPeriodEnd: '2025-09-30', cardIssuer: 'Synthetic', cardHolder: 'Synthetic',
          cardLastFour: '1234', totalDue: 72, minimumDue: 4, previousBalance: 0,
          creditLimit: 100000, availableCredit: 99928, purchasesAndCharges: 72, paymentsReceived: 0 };
      } else if (stage === 'cc_transactions') {
        const rawText = prompt.split('\n').find(line => line.startsWith('5||')) ?? '';
        requests.push(rawText);
        const cafe = { date: '2025-09-21', description: 'Orchard Cafe', amount: 21.5,
          type: 'debit', sourceLine: 4, confidence: 0.99, localCurrency: 'INR' };
        const books = { ...cafe, date: '2025-09-22',
          description: scenario === 'amount in description' ? 'HILLSIDE BOOKS 50.50' : 'Hillside Books',
          amount: scenario === 'wrong amount' ? 50.49 : 50.50, sourceLine: 5 };
        // The invalid type triggers an independent retry. An omission alone must not.
        content = requests.length === 1
          ? { transactions: [{ ...cafe, type: 'invalid' }],
            _debug: { droppedTransactions: [{ reason: 'unclear amount', rawText, sourceLine: 5 }] } }
          : { transactions: scenario === 'missing' ? [cafe] : [cafe, books] };
      } else {
        const ids = [...prompt.matchAll(/"id"\s*:\s*"([^"]+)"/g)].map(match => match[1]);
        content = Object.fromEntries(ids.map(id => [id, { category: 'shopping', transactionSubType: 'purchase',
          classificationStatus: 'resolved', confidence: 1 }]));
      }
      return route.fulfill({ json: { choices: [{ message: { role: 'assistant', content: JSON.stringify(content) },
        finish_reason: 'stop' }] } });
    });

    await page.goto('/');
    await page.getByRole('button', { name: 'Upload', exact: true }).click();
    await page.locator('#file-upload').setInputFiles({
      name: 'retry.pdf', mimeType: 'application/pdf', buffer: Buffer.from(pdf.output('arraybuffer')),
    });
    await page.locator('#cc-statement').click();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page).toHaveURL(/\/review/, { timeout: 75_000 });
    expect(requests).toHaveLength(2);
    expect(requests[0]).toContain(padded
      ? '[1] "22/09/2025 HILLSIDE BOOKS 50.50"||[2] ""' : '[3] "50.50"');
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      const confirm = page.getByRole('button', { name: 'Confirm & Import', exact: true });
      await expect(confirm).toBeVisible();
      const rows = await getReviewSessionTransactions(page);
      expect(rows.map(row => row.amount)).toEqual(scenario === 'missing' ? [21.5]
        : [21.5, scenario === 'wrong amount' ? 50.49 : 50.5]);
      const notice = page.getByText('Extraction incomplete', { exact: true });
      if (scenario === 'recovered' || scenario === 'padded narration') {
        await expect(notice).toHaveCount(0);
        await expect(confirm).toBeEnabled();
      } else {
        await expect(notice).toBeVisible();
        await expect(confirm).toBeDisabled();
        await page.getByText('Show extraction issues (1)').click();
        await expect(page.getByText(/PDF source line 5:.*unclear amount/)).toBeVisible();
      }
    }
    expect(requests).toHaveLength(2);
  });
}
