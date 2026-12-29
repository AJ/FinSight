import { test, expect } from '@playwright/test';
import { createServer } from 'node:net';
import path from 'node:path';
import { jsPDF } from 'jspdf';
import { seedLiveLLMSettings, getReviewSession } from './helpers/liveTestHelpers';
import { uploadFile, waitForUploadCompletion } from './helpers/e2eHelpers';
import { extractionStage, requestPrompt } from '../mocks/llmProtocol';
import { expectReviewRows } from './helpers/importContracts';
import { getTransactionsFromStorage } from '../utils/storageHelpers';
import { bankRow, seedLedger } from './helpers/uiFixtures';

test.beforeEach(async ({ context }) => { await seedLiveLLMSettings(context); });

test('a malformed CSV quote preserves the preceding posting and blocks confirmation', async ({ page }) => {
  test.setTimeout(90000);
  const csv = 'Date,Description,Debit,Credit\n2025-10-03,RECOVERED PURCHASE,10,\n2025-10-04,"Unclosed narration,20,';
  await page.goto('/');
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  await page.locator('#file-upload').setInputFiles({
    name: 'unclosed-narration.csv', mimeType: 'text/csv', buffer: Buffer.from(csv),
  });
  await page.locator('#bank-statement').click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await waitForUploadCompletion(page, 60000);
  await expect(page.getByText('Extraction incomplete', { exact: true })).toBeVisible();
  await expectReviewRows(page, [['RECOVERED PURCHASE', 10, 'debit']], 'bank');
  const savedReview = await page.evaluate(() => JSON.parse(sessionStorage.getItem('review-session-v1') ?? '{}'));
  expect(savedReview.sourceMetadata.extractionFailures).toEqual(expect.arrayContaining([
    { location: 'CSV structure', reason: 'Quoted field unterminated' },
    { location: 'CSV data record 2', reason: 'Too few fields: expected 4 fields but parsed 2' },
  ]));
  await page.reload();
  await expect(page.getByRole('button', { name: 'Confirm & Import', exact: true })).toBeDisabled();
  await expectReviewRows(page, [['RECOVERED PURCHASE', 10, 'debit']], 'bank');
  expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
});

for (const extension of ['xls', 'xlsx'] as const) {
  test(`a rejected ${extension} workbook leaves Upload open for a corrected workbook`, async ({ context, page }) => {
    test.setTimeout(90000);
    await seedLedger(context, [bankRow({ id: 'prior-workbook-row', description: 'Earlier saved posting' })]);
    const generations: string[] = [];
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/v1/chat/completions')) {
        generations.push(extractionStage(requestPrompt(request.postDataJSON())));
      }
    });
    await page.goto('/');
    const original = await getTransactionsFromStorage(page);
    expect(original.map(row => row.id)).toEqual(['prior-workbook-row']);
    await uploadFile(page, path.resolve(`tests/fixtures/multiple-transaction-sheets.${extension}`), { statementType: 'bank' });
    const upload = page.getByRole('dialog', { name: 'Upload Statement', exact: true });
    await expect(upload.getByText(/This workbook contains multiple worksheets/)).toBeVisible();
    expect(generations).toEqual([]);
    expect(await getReviewSession(page, { allowMissing: true })).toBeNull();
    expect(await getTransactionsFromStorage(page)).toEqual(original);

    await upload.locator('#file-upload').setInputFiles(path.resolve(`tests/fixtures/import-bank-statement.${extension}`));
    await page.locator('#bank-statement').click();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await waitForUploadCompletion(page, 60000);
    expect(generations).toContain('categorization');
    await expectReviewRows(page, [['RIVER CAFE', 10, 'debit'], ['SALARY CREDIT', 200, 'credit']], 'bank');
    const expectedDates = await page.evaluate(() => [3, 4].map(day => new Date(2025, 9, day).toISOString()));
    expect((await getReviewSession(page))?.transactions.map(row => row.date)).toEqual(expectedDates);
    expect(await getTransactionsFromStorage(page)).toEqual(original);
  });
}

test('real autodetection offers manual recovery for a PDF with postings and no statement summary', async ({ page }) => {
  test.setTimeout(180000);
  const pdf = new jsPDF();
  pdf.setFontSize(10);
  pdf.text('Transaction Activity Export', 15, 17);
  pdf.text('Date', 15, 29);
  pdf.text('Description', 48, 29);
  pdf.text('Amount', 132, 29);
  pdf.text('03/10/2025', 15, 39);
  pdf.text('RIVER CAFE PURCHASE', 48, 39);
  pdf.text('12.50', 132, 39);
  const requests: string[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/v1/chat/completions')) {
      requests.push(extractionStage(requestPrompt(request.postDataJSON())));
    }
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  await page.locator('#file-upload').setInputFiles({
    name: 'transaction-activity-export.pdf', mimeType: 'application/pdf',
    buffer: Buffer.from(pdf.output('arraybuffer')),
  });
  await page.locator('#auto-detect').click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect.poll(() => requests.filter(stage => stage === 'typeDetection'), { timeout: 60000 }).toEqual(['typeDetection']);
  await expect(page.locator('#auto-detect')).toHaveCount(0);
  await expect(page.getByText("Couldn't determine the statement type automatically", { exact: false })).toBeVisible({ timeout: 90000 });
  await expect(page.locator('#bank-statement')).toBeVisible();
  await expect(page.locator('#cc-statement')).toBeVisible();
  expect(requests.filter(stage => stage === 'transactions' || stage === 'summary')).toEqual([]);
  expect(await getReviewSession(page, { allowMissing: true })).toBeNull();
  await page.locator('#bank-statement').click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await waitForUploadCompletion(page, 90000);
  await expectReviewRows(page, [['RIVER CAFE PURCHASE', 12.5, 'debit']], 'bank');
  expect(requests.filter(stage => stage === 'typeDetection')).toEqual(['typeDetection']);
  expect(requests).toContain('transactions');
  expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
});

test('a failed Upload connection can be replaced with the real local model', async ({ page }) => {
  let connectionAttempts = 0;
  const unavailable = createServer(socket => {
    connectionAttempts++;
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    unavailable.once('error', reject);
    unavailable.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = unavailable.address();
    if (!address || typeof address === 'string') throw new Error('Expected a local TCP address');
    const failedUrl = `http://localhost:${address.port}`;
    await page.goto('/');
    await page.getByRole('button', { name: 'Upload', exact: true }).click();
    const upload = page.getByRole('dialog', { name: 'Upload Statement', exact: true });
    await upload.getByText('AI Connected', { exact: true }).locator('..').getByRole('button').click();
    const server = upload.getByPlaceholder('http://localhost:1234', { exact: true });
    const connect = upload.getByRole('button', { name: 'Connect', exact: true });
    const connectedUrl = await server.inputValue();
    const originalModel = await upload.getByRole('combobox').nth(1).innerText();
    await server.fill(failedUrl);
    await connect.click();
    await expect(upload.getByText('Failed', { exact: true })).toBeVisible();
    expect(connectionAttempts).toBeGreaterThan(0);
    await expect(upload.getByText('Connected', { exact: true })).toHaveCount(0);
    await expect(upload.getByRole('combobox')).toHaveCount(1);

    await server.fill(connectedUrl);
    await connect.click();
    await expect(upload.getByText('Connected', { exact: true })).toBeVisible();
    await expect(upload.getByRole('combobox').nth(1)).toHaveText(originalModel);
    const storage = await page.evaluate(() => localStorage.getItem('settings-storage'));
    expect(JSON.parse(storage ?? '{}')).toMatchObject({ state: {
      llmProvider: 'lmstudio', llmServerUrl: connectedUrl, llmModel: originalModel,
    } });
  } finally {
    await new Promise<void>((resolve, reject) => {
      unavailable.close(error => error ? reject(error) : resolve());
    });
  }
});

test('cancelling a live PDF extraction unlocks connection settings and only the replacement reaches Review', async ({ page, context }) => {
  test.setTimeout(300000);
  await seedLedger(context, [bankRow({ id: 'prior-posting', description: 'Earlier saved posting' })]);
  await page.goto('/');
  const original = await getTransactionsFromStorage(page);
  expect(original.map(row => row.id)).toEqual(['prior-posting']);

  const uploadButton = page.getByRole('button', { name: 'Upload', exact: true });
  await uploadButton.click();
  const upload = page.getByRole('dialog', { name: 'Upload Statement', exact: true });
  const compact = upload.getByText('AI Connected', { exact: true }).locator('..');
  await compact.getByRole('button').click();
  const server = upload.getByPlaceholder('http://localhost:1234', { exact: true });
  const connect = upload.getByRole('button', { name: 'Connect', exact: true });
  const selectors = upload.getByRole('combobox');
  await expect(selectors).toHaveCount(2);
  await expect(server).toBeEnabled();
  const serverBefore = await server.inputValue();
  const settingsBefore = await selectors.allTextContents();

  const [request] = await Promise.all([
    page.waitForRequest(candidate => candidate.method() === 'POST'
      && new URL(candidate.url()).pathname.endsWith('/v1/chat/completions')
      && extractionStage(requestPrompt(candidate.postDataJSON())) === 'transactions', { timeout: 180000 }),
    (async () => {
      await upload.locator('#file-upload').setInputFiles('tests/fixtures/import-bank-statement.pdf');
      await page.locator('#bank-statement').click();
      await page.getByRole('button', { name: 'Continue', exact: true }).click();
    })(),
  ]);
  await expect(server).toBeDisabled();
  await expect(connect).toBeDisabled();
  for (const selector of await selectors.all()) await expect(selector).toBeDisabled();

  await upload.getByRole('button', { name: 'Close upload dialog' }).click();
  const cancellation = page.getByRole('dialog', { name: 'Cancel Processing?' });
  await cancellation.getByRole('button', { name: 'Continue Processing', exact: true }).click();
  await expect(cancellation).toHaveCount(0);
  await expect(server).toBeDisabled();
  await upload.getByRole('button', { name: 'Close upload dialog' }).click();
  const [aborted] = await Promise.all([
    page.waitForEvent('requestfailed', { predicate: failed => failed === request, timeout: 10000 }),
    cancellation.getByRole('button', { name: 'Yes, Cancel', exact: true }).click(),
  ]);
  expect(aborted.failure()?.errorText).toContain('ERR_ABORTED');
  await expect(upload).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
  expect(await getTransactionsFromStorage(page)).toEqual(original);

  await uploadButton.click();
  await compact.getByRole('button').click();
  await expect(server).toBeEnabled();
  await expect(server).toHaveValue(serverBefore);
  await expect(connect).toBeEnabled();
  expect(await selectors.allTextContents()).toEqual(settingsBefore);
  for (const selector of await selectors.all()) await expect(selector).toBeEnabled();

  await upload.locator('#file-upload').setInputFiles('tests/fixtures/duplicate-bank-import.csv');
  await page.locator('#bank-statement').click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await waitForUploadCompletion(page, 90000);
  const expected = [['GROCERY PURCHASE', 12.5, 'debit'], ['SALARY RECEIVED', 200, 'credit']] as const;
  await expectReviewRows(page, expected, 'bank');
  await page.reload();
  await expectReviewRows(page, expected, 'bank');
  expect(await getTransactionsFromStorage(page)).toEqual(original);
});

test('a dropped CSV reaches Review with exact rows and cancelling saves nothing', async ({ page }) => {
  test.setTimeout(180000);
  const modelResponses: number[] = [];
  page.on('response', response => {
    if (response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/v1/chat/completions')) {
      modelResponses.push(response.status());
    }
  });
  const csv = 'Date,Description,Amount,Type\n2025-10-03,GROCERY PURCHASE,12.50,Debit\n2025-10-04,SALARY RECEIVED,200.00,Credit';
  await page.goto('/');
  await page.getByRole('button', { name: 'Upload Statement', exact: true }).click();
  const file = await page.evaluateHandle(contents => {
    const data = new DataTransfer();
    data.items.add(new File([contents], 'dropped-bank-statement.csv', { type: 'text/csv' }));
    return data;
  }, csv);
  await page.getByText('Drag and drop your file here, or click to browse', { exact: true }).dispatchEvent('drop', { dataTransfer: file });
  await page.locator('#bank-statement').click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await waitForUploadCompletion(page, 150000);

  expect(modelResponses).toContain(200);
  await expectReviewRows(page, [['GROCERY PURCHASE', 12.5, 'debit'], ['SALARY RECEIVED', 200, 'credit']], 'bank');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await page.reload();
  expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
  expect(await getTransactionsFromStorage(page, { allowMissing: true })).toEqual([]);
});

test('experimental source-only inventory identifies controlled omissions after a real PDF import', async ({ page }) => {
  test.skip(process.env.NEXT_PUBLIC_PDF_TRANSACTION_INVENTORY_DIAGNOSTIC !== 'true',
    'Requires an isolated development server built with the dedicated inventory diagnostic flag.');
  test.setTimeout(360000);
  const sourceLines = new Map<number, string>();
  const diagnosticLogs: string[] = [];
  let diagnosticRequests = 0;
  page.on('console', message => {
    const prefix = '[PDF transaction inventory diagnostic]';
    if (message.text().startsWith(prefix)) diagnosticLogs.push(message.text().slice(prefix.length).trim());
  });
  page.on('request', request => {
    if (!request.url().endsWith('/v1/chat/completions')) return;
    const body: unknown = request.postDataJSON();
    if (!body || typeof body !== 'object' || !('messages' in body) || !Array.isArray(body.messages)) return;
    if (body.messages.some(message => message && typeof message === 'object' && 'content' in message
      && typeof message.content === 'string' && message.content.startsWith('Identify every transaction occurrence in the numbered source.'))) diagnosticRequests++;
    for (const message of body.messages) {
      if (!message || typeof message !== 'object' || !('content' in message) || typeof message.content !== 'string') continue;
      for (const line of message.content.split('\n')) {
        const reference = /^(\d+)\|\|/.exec(line);
        if (reference) sourceLines.set(Number(reference[1]), line);
      }
    }
  });
  await page.goto('/');
  await uploadFile(page, path.resolve('tests/fixtures/import-bank-statement.pdf'), { statementType: 'bank' });
  await waitForUploadCompletion(page, 300000);
  const session = await getReviewSession(page);
  expect(session?.transactions).toHaveLength(3);
  const rows = session!.transactions;
  expect(rows.map(row => row.amount).sort((a, b) => Number(a) - Number(b))).toEqual([10, 20, 200]);
  expect(rows.find(row => row.amount === 20)?.description).toContain('WRAPPED-REF-0525');
  const references = rows.map(row => row.sourceLine);
  expect(references.every(reference => typeof reference === 'number' && sourceLines.has(reference))).toBe(true);
  expect(new Set(references).size).toBe(3);
  expect(sourceLines.size).toBeGreaterThan(3);
  expect(diagnosticRequests, JSON.stringify(diagnosticLogs)).toBe(1);
  expect(diagnosticLogs).toHaveLength(1);
  const report: unknown = JSON.parse(diagnosticLogs[0]);
  expect(report).toMatchObject({ status: 'complete', inventoryCount: 3, extractedCount: 3,
    requests: 1, inventoryOnlyStartLines: [], extractionOnlyStartLines: [] });
  if (!report || typeof report !== 'object' || !('inventoryStartLines' in report) || !Array.isArray(report.inventoryStartLines)) throw new Error('Invalid diagnostic report');
  const starts: unknown[] = report.inventoryStartLines;
  expect(starts.every(reference => typeof reference === 'number' && Number.isSafeInteger(reference) && sourceLines.has(reference))).toBe(true);
  expect(new Set(starts).size).toBe(starts.length);
  expect([...starts].sort()).toEqual([...references].sort());
  // Compare the same independent inventory with complete and deliberately incomplete lists.
  expect(starts.filter(reference => !references.includes(Number(reference)))).toEqual([]);
  for (const removed of references) {
    const remaining = references.filter(reference => reference !== removed);
    expect(starts.filter(reference => !remaining.includes(Number(reference)))).toEqual([removed]);
  }
  const wrongReferences = references.map(() => 999);
  expect(starts.filter(reference => !wrongReferences.includes(Number(reference)))).toHaveLength(3);
  console.log('Inventory experiment', { sourceLines: sourceLines.size, transactions: starts.length,
    report, wrongReferenceFalseGaps: 3,
    limitation: 'A reference difference alone cannot distinguish an omission from an incorrect extracted reference.' });
});

test('real PDF import retains an ambiguous date and offers a soft Review advisory', async ({ page }) => {
  test.setTimeout(360000);
  const pdf = new jsPDF();
  pdf.setFontSize(12);
  pdf.text([
    'Example Bank Statement',
    'Account: 12345678',
    'Currency: INR',
    'Opening balance: 100.00',
    'Closing balance: 88.00',
    'Date                 Description                       Debit       Credit',
    '04/07/2025       Example merchant                12.00',
  ], 15, 20);
  await page.goto('/');
  await page.getByRole('button', { name: 'Upload Statement', exact: true }).click();
  await expect(page.getByText('Upload Your Statement')).toBeVisible();
  await page.locator('#file-upload').setInputFiles({ name: 'ambiguous-date.pdf', mimeType: 'application/pdf',
    buffer: Buffer.from(pdf.output('arraybuffer')) });
  await page.locator('#bank-statement').click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await waitForUploadCompletion(page, 300000);
  const session = await getReviewSession(page);
  expect(session?.transactions).toHaveLength(1);
  const row = session!.transactions[0];
  expect(row.amount).toBe(12);
  expect(row.sourceDateText).toBe('04/07/2025');
  expect(row.reviewReasons).toContain('date_interpretation_uncertain');
  expect(Number.isFinite(new Date(String(row.date)).getTime())).toBe(true);
  await page.getByRole('region', { name: 'Statement verification', exact: true })
    .getByRole('button', { name: /^Verification (Warnings|Failed)$/ }).click();
  await expect(page.getByRole('region', { name: 'Statement verification', exact: true })
    .getByText('Date interpretation uncertain', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Review flags for Example merchant/ }).click();
  const details = page.getByRole('dialog', { name: 'Review details', exact: true });
  await expect(details.getByText('04/07/2025', { exact: true })).toBeVisible();
  await expect(details.getByText('Inconclusive', { exact: true })).toBeVisible();
  // No supported source pattern means the app must not claim automatic date verification.
  expect(row.dismissedReviewReasons ?? []).not.toContain('date_interpretation_uncertain');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Show flagged transactions', exact: true }).click();
  expect((await getReviewSession(page))?.transactions[0].reviewReasons).toContain('date_interpretation_uncertain');
});

test('real LM Studio bank auto-detection retains every known row and its wrapped reference', async ({ page }) => {
  test.setTimeout(360000);
  const prompts: string[] = [];
  const plannerLogs: string[] = [];
  const transactionRequests: Array<{ prompt: string; cap: number }> = [];
  if (process.env.PDF_COMPACT_RETRY_PROBE === 'true') {
    await page.route('**/v1/chat/completions', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      const body: unknown = route.request().postDataJSON();
      const prompt = requestPrompt(body);
      if (extractionStage(prompt) !== 'transactions') return route.continue();
      const cap = body && typeof body === 'object' && 'max_tokens' in body && typeof body.max_tokens === 'number'
        ? body.max_tokens : 0;
      transactionRequests.push({ prompt, cap });
      if (transactionRequests.length !== 1) return route.continue();
      // Fail validation once at the provider boundary. Every subsequent response is live.
      await route.fulfill({
        headers: { 'access-control-allow-origin': '*' },
        json: { choices: [{ message: { content: JSON.stringify({ transactions: 'invalid'.repeat(3000) }) },
          finish_reason: 'stop' }] },
      });
    });
  }
  page.on('console', message => {
    if (!message.text().includes('[bank_transactions: chunk planner]')) return;
    plannerLogs.push(message.text());
  });
  page.on('request', request => {
    if (!request.url().endsWith('/v1/chat/completions')) return;
    const body: unknown = request.postDataJSON();
    if (!body || typeof body !== 'object' || !('messages' in body) || !Array.isArray(body.messages)) return;
    prompts.push(body.messages.map((message: unknown) => message && typeof message === 'object' && 'content' in message ? String(message.content) : '').join('\n'));
  });
  await page.goto('/');
  await uploadFile(page, path.resolve('tests/fixtures/import-bank-statement.pdf'), { statementType: 'auto' });
  await waitForUploadCompletion(page, 300000);
  expect(prompts.filter(prompt => prompt.includes(
    'Analyze this document and determine whether it is a BANK statement or a CREDIT CARD statement.',
  ))).toHaveLength(1);
  if (process.env.PDF_COMPACT_RETRY_PROBE === 'true') {
    expect(transactionRequests).toHaveLength(2);
    const [first, retry] = transactionRequests;
    expect(retry.prompt.startsWith(first.prompt)).toBe(true);
    const feedback = retry.prompt.slice(first.prompt.length);
    expect(feedback).toContain('transactions must be an array');
    expect(feedback.length).toBeLessThan(2300);
    expect(retry.cap).toBeGreaterThan(0);
  }
  if (process.env.PDF_COMPACT_RETRY_PROBE === 'true') {
    const variant = process.env.NEXT_PUBLIC_PDF_BASELINE_CHUNKER === 'true' ? 'baseline' : 'sequential';
    expect(plannerLogs.some(log => log.includes(variant) && !log.includes('unknown context capacity')), plannerLogs.join('\n')).toBe(true);
  }
  const session = await getReviewSession(page);
  expect(session).not.toBeNull();
  expect(session?.statementType).toBe('bank');
  const rows = session!.transactions;
  expect(rows).toHaveLength(3);
  const actual = await page.evaluate(rows => rows.map(row => {
    const day = new Date(String(row.date));
    return [[day.getFullYear(), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0')].join('-'), row.amount, row.type];
  }).sort(), rows);
  expect(actual).toEqual([
    ['2025-10-03', 10, 'debit'], ['2025-10-04', 200, 'credit'], ['2025-10-05', 20, 'debit'],
  ]);
  expect(rows.every(row => row.sourceType === 'bank')).toBe(true);
  expect(rows.find(row => row.amount === 10)?.description).toContain('RIVER CAFE MORNING ORDER');
  expect(rows.find(row => row.amount === 200)?.description).toContain('SALARY CREDIT ACME');
  expect(rows.find(row => row.amount === 20)?.description).toContain('WRAPPED-REF-0525');
  await expect(page.getByText('Extraction incomplete', { exact: true })).toHaveCount(0);
  await expect(page.locator('tbody tr')).toHaveCount(3);
  expect(prompts.some(prompt => prompt.includes('100||04/03/2026') && prompt.includes('STARBUCKS MUMBAI'))).toBe(false);
  const profiles = await page.evaluate(() => {
    const settings = JSON.parse(localStorage.getItem('settings-storage') || '{}').state;
    return Object.entries(settings.tokenBudgetProfiles ?? {}).map(([key, value]) => ({ key: JSON.parse(key), value }));
  });
  for (const task of ['bank_summary', 'bank_transactions']) {
    const profile = profiles.find(profile => profile.key[3] === task)?.value;
    expect(profile).toMatchObject({ inputs: expect.arrayContaining([expect.objectContaining({ characters: expect.any(Number), tokens: expect.any(Number) })]),
      outputs: expect.arrayContaining([expect.objectContaining({ records: expect.any(Number), tokens: expect.any(Number) })]) });
  }
});
