import { test, expect } from '@playwright/test';
import path from 'node:path';
import { uploadFile, waitForUploadCompletion, setupTestContext } from './helpers/e2eHelpers';
import { BANK_CLEAN_ROWS, expectReviewRows } from './helpers/importContracts';
import { installLLMBoundary } from '../mocks/browserLlmBoundary';
import { getReviewSessionTransactions, getTransactionsFromStorage } from '../utils/storageHelpers';

const fixtureDir = path.resolve('tests/fixtures');
// The PDF has 68 postings per page. Each new page adds three separator
// lines and a heading. Compute references before inspecting any requests.
const postings = Array.from({ length: 408 }, (_, index) => {
  const n = index + 1;
  const merchant = n === 3 ? 2 : n;
  const date = `2025-02-${String(merchant % 28 + 1).padStart(2, '0')}`;
  const description = `SYNTHETIC MERCHANT NUMBER ${merchant} PURCHASE`;
  const amount = 100 + merchant;
  const sourceLine = index + 2 + 4 * Math.floor(index / 68);
  const printed = `${sourceLine}||${date} ${description} REFERENCE ${1000 + n} AMOUNT ${amount}.00 DEBIT`;
  return { printed, transaction: { sourceLine, date, description, amount, type: 'debit' } };
});

// These checks concern source references. Answer each classification request
// explicitly so malformed replies cannot silently trigger keyword fallback.
function classifications(prompt: string) {
  const rows: unknown = JSON.parse(prompt.split('Categorize these transactions:')[1].split('Return a JSON object keyed')[0]);
  if (!Array.isArray(rows) || !rows.length) throw new Error('Expected a classification batch');
  return JSON.stringify(Object.fromEntries(rows.map((row: unknown) => {
    if (!row || typeof row !== 'object' || !('id' in row) || typeof row.id !== 'string') {
      throw new Error('Missing transaction ID');
    }
    return [row.id, { classificationStatus: 'unresolved', reason: 'The purpose has not been established.' }];
  })));
}

test('preserves 408 bank purchases across overlapping PDF requests and Review reload', async ({ context, page }) => {
  test.setTimeout(180000);
  await setupTestContext(context);
  const ranges: { start: number; end: number }[] = [];
  const earlierWins = new Set<number>();
  const laterWins = new Set<number>();
  await installLLMBoundary(page, (stage, prompt) => {
    if (stage === 'summary') return JSON.stringify({ bankName: 'ACME BANK', statementDate: '2025-02-28' });
    if (stage === 'categorization') return classifications(prompt);
    if (stage !== 'transactions') throw new Error(`Unexpected stage ${stage}`);

    const numbered = prompt.split('\n').filter(line => /^\d+\|\|/.test(line));
    const start = Number.parseInt(numbered[0], 10);
    const end = Number.parseInt(numbered[numbered.length - 1], 10);
    const previous = ranges.at(-1);
    expect(start).toBe(previous ? previous.end - 4 : 1);
    expect(end).toBeGreaterThan(previous?.end ?? 0);
    expect(numbered.map(line => Number.parseInt(line, 10)))
      .toEqual(Array.from({ length: end - start + 1 }, (_, i) => start + i));
    ranges.push({ start, end });

    const section = postings.filter(({ transaction: tx }) => tx.sourceLine >= start && tx.sourceLine <= end);
    for (const { printed, transaction: tx } of section) {
      expect(numbered[tx.sourceLine - start], `Printed posting on line ${tx.sourceLine}`).toBe(printed);
    }
    // On even lines the first reading is wrong. On odd lines the second
    // reading is wrong. Only repeated lines receive conflicting answers.
    const transactions = section.map(({ transaction: tx }) => {
      const repeated = previous && tx.sourceLine <= previous.end;
      const willRepeat = end < 429 && tx.sourceLine > end - 5;
      const even = tx.sourceLine % 2 === 0;
      if (repeated) (even ? laterWins : earlierWins).add(tx.sourceLine);
      const wrong = repeated ? !even : willRepeat && even;
      return { ...tx, amount: wrong ? tx.amount + 1000 : tx.amount, confidence: wrong ? 0.4 : 0.99 };
    });
    return JSON.stringify({ transactions });
  }, 32768);

  await page.goto('/');
  await uploadFile(page, path.join(fixtureDir, 'bank_chunked.pdf'), { statementType: 'bank' });
  await waitForUploadCompletion(page, 120000);
  expect(ranges.length).toBeGreaterThan(1);
  expect(ranges.at(-1)?.end).toBe(429);
  expect(earlierWins.size).toBeGreaterThan(0);
  expect(laterWins.size).toBeGreaterThan(0);

  const rows = await getReviewSessionTransactions(page);
  expect(rows).toHaveLength(408);
  const byLine = new Map(rows.map(row => [row.sourceLine, row]));
  expect(byLine.size).toBe(408);
  const dates = await page.evaluate(days => days.map(day => new Date(day + 'T00:00:00').toISOString()),
    postings.map(({ transaction }) => transaction.date));
  for (const [index, { transaction }] of postings.entries()) {
    const row = byLine.get(transaction.sourceLine);
    expect(row).toMatchObject({ ...transaction, date: dates[index], sourceType: 'bank' });
    expect(row?.reviewReasons ?? []).not.toContain('source_line_missing');
  }
  expect(byLine.get(3)?.id).not.toEqual(byLine.get(4)?.id);
  await page.reload();
  expect(await getReviewSessionTransactions(page)).toEqual(rows);
  expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
});

test('rejects an oversized summary before generation and stages no rows', async ({ context, page }) => {
  test.setTimeout(90000);
  await setupTestContext(context);
  const boundary = await installLLMBoundary(page, stage => {
    throw new Error(`Unexpected request during oversized statement failure: ${stage}`);
  }, 4096);
  await page.goto('/');
  await uploadFile(page, path.join(fixtureDir, 'bank_chunked.pdf'), { statementType: 'bank' });
  await expect(page.getByRole('alert').filter({ hasText: /Summary extraction failed.*context window \(4096 tokens\)/ })).toBeVisible({ timeout: 60000 });
  expect(boundary.getCapturedPrompts()).toEqual([]);
  expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
  expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
});

test('a real CSV stages all known postings without a missing PDF reference advisory', async ({ context, page }) => {
  await setupTestContext(context);
  await installLLMBoundary(page, (stage, prompt) => {
    if (stage !== 'categorization') throw new Error(`Unexpected CSV request: ${stage}`);
    return classifications(prompt);
  });
  await page.goto('/');
  await uploadFile(page, path.join(fixtureDir, 'bank_clean.csv'), { statementType: 'bank' });
  await waitForUploadCompletion(page);
  await expectReviewRows(page, BANK_CLEAN_ROWS, 'bank');
  const rows = await getReviewSessionTransactions(page);
  for (const row of rows) {
    expect(row.sourceLine).toBeUndefined();
    expect(row.reviewReasons ?? []).not.toContain('source_line_missing');
  }
});
