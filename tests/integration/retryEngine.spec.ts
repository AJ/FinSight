import { expect, test } from '@playwright/test';
import path from 'node:path';
import { setupTestContext, uploadFile, waitForUploadCompletion } from '../e2e/helpers/e2eHelpers';
import { expectReviewRows } from '../e2e/helpers/importContracts';
import { installLLMBoundary } from '../mocks/browserLlmBoundary';
import { getTransactionsFromStorage } from '../utils/storageHelpers';

const fixture = path.resolve('tests/fixtures/debit-marker-statement.pdf');
const sourceRows = [
  { date: '2025-10-03', description: 'RIVER CAFE', amount: 10, type: 'debit' },
];

test('a rejected source reference produces targeted retry feedback and stages only the corrected rows', async ({ context, page }) => {
  test.setTimeout(90000);
  await setupTestContext(context);
  const transactionPrompts: string[] = [];
  await installLLMBoundary(page, (stage, prompt) => {
    if (stage === 'summary') return JSON.stringify({ openingBalance: 100, closingBalance: 90 });
    if (stage === 'categorization') return '[]';
    if (stage !== 'transactions') throw new Error(`Unexpected stage: ${stage}`);

    transactionPrompts.push(prompt);
    if (transactionPrompts.length === 1) {
      return JSON.stringify({ transactions: [{ ...sourceRows[0], sourceLine: -1 }] });
    }
    const transactions = sourceRows.map(row => {
      const marker = row.description;
      const source = prompt.split('\n').find(line => /^\d+\|\|/.test(line) && line.includes(marker));
      if (!source) throw new Error(`Missing numbered fixture posting: ${marker}`);
      return { ...row, sourceLine: Number(source.split('||')[0]) };
    });
    return JSON.stringify({ transactions });
  }, 16384);

  await page.goto('/');
  await uploadFile(page, fixture, { statementType: 'bank' });
  await waitForUploadCompletion(page);
  expect(transactionPrompts).toHaveLength(2);
  expect(transactionPrompts[0]).not.toContain('VALIDATION ERRORS TO FIX');
  expect(transactionPrompts[1]).toContain('VALIDATION ERRORS TO FIX');
  expect(transactionPrompts[1]).toContain('sourceLine must identify a non-header source-body line');
  await expectReviewRows(page, sourceRows.map(row => [row.description, row.amount, row.type]), 'bank');
  expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
});
