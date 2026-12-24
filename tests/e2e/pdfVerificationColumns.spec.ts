import { test, expect } from '@playwright/test';
import { jsPDF } from 'jspdf';
import { setupTestContext } from './helpers/e2eHelpers';
import { installLLMBoundary } from '../mocks/browserLlmBoundary';
import { getReviewSessionTransactions } from '../utils/storageHelpers';

// Only the model replies are controlled. The PDFs pass through the real
// geometry, numbering, validation, classification and Review session code.
for (const scenario of ['balance', 'indicator', 'description', 'duplicate'] as const) {
  test('PDF verification in Review — ' + scenario, async ({ context, page }) => {
    await setupTestContext(context);
    const indicator = scenario === 'indicator';
    const duplicate = scenario === 'duplicate';
    const names = duplicate ? ['Metro Rail', 'Metro Rail'] : ['BP', 'Coffee shop'];
    const pdf = new jsPDF();
    pdf.setFontSize(10);
    const closing = indicator ? 650 : duplicate ? 400 : 450;
    pdf.text(['Example Bank Statement', 'Account 12345678', 'Currency INR',
      'Opening balance 600.00', 'Closing balance ' + closing.toFixed(2)], 12, 15);
    const lines = [
      ['Date', 'Description', indicator ? 'Amount' : 'Debit', indicator ? 'Dr/Cr' : 'Balance'],
      ['15/07/2025', names[0], '100.00', indicator ? 'CR' : '500.00'],
      ['15/07/2025', names[1], duplicate ? '100.00' : '50.00', indicator ? 'DR' : closing.toFixed(2)],
    ];
    lines.forEach((row, i) => row.forEach((cell, j) => pdf.text(cell, [12,55,125,165][j], 50 + 8*i)));
    await installLLMBoundary(page, (stage, prompt) => {
      if (stage === 'summary') return JSON.stringify({ statementDate: '2025-07-31', openingBalance: 600,
        closingBalance: closing, statementPeriodStart: '2025-07-01', statementPeriodEnd: '2025-07-31' });
      if (stage === 'transactions') {
        const rows = prompt.split('\n').filter(line => /^\d+\|\|15\/07\/2025/.test(line));
        expect(rows).toHaveLength(2);
        return JSON.stringify({ transactions: rows.map((line, i) => ({
          date: '2025-07-15', sourceDateText: '15/07/2025', sourceLine: parseInt(line, 10),
          description: names[i], amount: i ? (duplicate ? 100 : 50) : scenario === 'balance' ? 500 : 100,
          type: 'debit', localCurrency: 'INR', confidence: 0.99,
        })) });
      }
      if (stage !== 'categorization') throw Error(stage);
      const ids = [...prompt.matchAll(/"id"\s*:\s*"([^"]+)"/g)];
      return JSON.stringify(Object.fromEntries(ids.map(m => [m[1], { classificationStatus: 'resolved',
        transactionSubType: 'purchase', category: 'groceries', confidence: 0.96 }])));
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Upload Statement', exact: true }).click();
    await page.locator('#file-upload').setInputFiles({ name: 'source.pdf', mimeType: 'application/pdf',
      buffer: Buffer.from(pdf.output('arraybuffer')) });
    await page.locator('#bank-statement').click();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.waitForURL('**/review');
    const rows = await getReviewSessionTransactions(page);
    expect(rows).toHaveLength(2);
    expect(rows[0].reviewReasons ?? []).not.toContain('date_unchecked');
    if (scenario === 'description') {
      expect(rows[0].reviewReasons ?? []).not.toContain('description_unconfirmed');
      await expect(page.getByText('Verification Passed', { exact: true })).toBeVisible();
      return;
    }
    const label = duplicate ? 'Possible duplicate' : indicator ? 'Possible direction mismatch' : 'Check transaction amount';
    await page.reload();
    await page.getByRole('button', { name: 'Review flags for ' + names[0] }).last().click();
    await expect(page.getByRole('dialog').getByText(label, { exact: true })).toBeVisible();
    await expect(page.getByRole('dialog')).not.toContainText('Date could not be verified');
  });
}
