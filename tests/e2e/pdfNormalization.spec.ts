import { test, expect } from '@playwright/test';
import { jsPDF } from 'jspdf';
import { setupTestContext } from '@tests/e2e/helpers/e2eHelpers';
import { getReviewSessionTransactions } from '@tests/utils/storageHelpers';

for (const layout of ['plain', 'table'] as const) {
  test('preserve PDF dates and order references through Review with ' + layout + ' text', async ({ page, context }) => {
    test.setTimeout(120_000);
    await setupTestContext(context);
    const pdf = new jsPDF({ unit: 'pt' });
    pdf.setFontSize(10);
    pdf.text('Synthetic Barclays Credit Card Statement April 2025', 30, 30);
    if (layout === 'table') {
      const print = (cells: string[], y: number) =>
        cells.forEach((value, i) => pdf.text(value, [30, 150, 400][i], y));
      print(['Date', 'Description', 'Amount'], 60);
      print(['17/04/2025', 'Cafe Order #123', '21.50'], 80);
      print(['19/04/2025', 'Books', '50.50'], 100);
    } else {
      pdf.text('Amount INR', 30, 60);
      pdf.text('17/04/2025 Cafe 21.50', 30, 80);
      pdf.addPage();
      pdf.text('19/04/2025 Books 50.50', 30, 40);
    }

    const requests: string[][] = [];
    await page.route(/\/v1\/(chat\/completions|models)/, async route => {
      const request = route.request();
      if (request.url().endsWith('/models')) return route.fulfill({ json: { data: [] } });
      const stage = request.headers()['x-extraction-stage'];
      let content;
      if (stage === 'cc_summary') {
        content = { statementDate: '2025-04-30', statementPeriodStart: '2025-04-01',
          statementPeriodEnd: '2025-04-30', cardIssuer: 'Synthetic', cardHolder: 'Synthetic',
          totalDue: 72, minimumDue: 4, creditLimit: 100000, availableCredit: 99928, previousBalance: 0 };
      } else if (stage === 'cc_transactions') {
        const lines: string[] = request.postDataJSON().messages
          .flatMap((message: { content: string }) => message.content.split('\n'))
          .filter((line: string) => /^\d+\|\|/.test(line));
        requests.push(lines);
        content = { transactions: lines.filter(line => /Cafe|Books/.test(line)).map(line => ({
          sourceLine: Number.parseInt(line, 10), date: line.includes('Cafe') ? '2025-04-17' : '2025-04-19',
          description: line.includes('Books') ? 'Books' : layout === 'table' ? 'Cafe Order #123' : 'Cafe',
          amount: line.includes('Cafe') ? 21.50 : 50.50, type: 'debit', confidence: 0.99,
        })) };
      } else return route.abort();
      return route.fulfill({ json: { choices: [{ message: { role: 'assistant', content: JSON.stringify(content) },
        finish_reason: 'stop' }] } });
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Upload', exact: true }).click();
    await page.locator('#file-upload').setInputFiles({
      name: 'normalization.pdf', mimeType: 'application/pdf', buffer: Buffer.from(pdf.output('arraybuffer')),
    });
    await page.locator('#cc-statement').click();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page).toHaveURL(/\/review/, { timeout: 75_000 });
    expect(requests).toHaveLength(1);
    expect(requests[0].slice(1)).toEqual(layout === 'table' ? [
      '2||[1] "Date"||[2] "Description"||[3] "Amount"',
      '3||[1] "17/04/2025"||[2] "Cafe Order #123"||[3] "21.50"',
      '4||[1] "19/04/2025"||[2] "Books"||[3] "50.50"',
    ] : ['2||Amount INR', '3||17/04/2025 Cafe 21.50', '4||', '5||--- PAGE BREAK ---', '6||', '7||19/04/2025 Books 50.50']);
    const rows = await getReviewSessionTransactions(page);
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.amount === 21.50)).toMatchObject({
      description: layout === 'table' ? 'Cafe Order #123' : 'Cafe', type: 'debit',
    });
    expect(rows.find(row => row.amount === 50.50)).toMatchObject({ description: 'Books', type: 'debit' });
  });
}
