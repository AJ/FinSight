import { test, expect, type Page } from '@playwright/test';
import { setupTestContext } from '@tests/e2e/helpers/e2eHelpers';
import type { SavedInsightsResult } from '@/lib/store/insightsStore';
import {
  skipIfNoLiveLLM,
  seedLiveLLMSettings,
  seedTransactions,
  elapsedSince,
} from '@tests/e2e/helpers/liveTestHelpers';
import { clearAllStorage } from '@tests/utils/storageHelpers';
import { LLM_TEST_TIMEOUT } from '@tests/e2e/helpers/liveTimeouts';

// Sample transactions for insights context — realistic data with clear spending patterns
const SAMPLE_TRANSACTIONS = Array.from({ length: 15 }, (_, i) => ({
  id: `test-insights-${i}`,
  date: `2025-08-${String(i + 1).padStart(2, '0')}`,
  description: [
    'AMAZON INDIA',
    'SWIGGY',
    'ZEPTO',
    'DMART',
    'UBER',
    'ELECTRICITY BILL',
    'NETFLIX',
    'SALARY CREDIT',
    'RENT PAYMENT',
    'PHONE RECHARGE',
    'FUEL',
    'GROCERY STORE',
    'PHARMACY',
    'RESTAURANT',
    'GYM MEMBERSHIP',
  ][i],
  amount: [1299, 450, 765, 907, 320, 2400, 649, 75000, 15000, 299, 3500, 1200, 380, 950, 2000][i],
  type: i === 7 ? 'credit' : 'debit',
  sourceType: i === 7 || i === 8 ? 'bank' : 'credit_card',
  transactionSubType: i === 7 ? 'income' : 'purchase',
  category: [
    'shopping',
    'dining',
    'dining',
    'groceries',
    'transportation',
    'utilities',
    'entertainment',
    'income',
    'housing',
    'utilities',
    'transportation',
    'groceries',
    'healthcare',
    'dining',
    'healthcare',
  ][i],
  localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
}));

const VALID_INSIGHT_TYPES = new Set([
  'category_trend', 'merchant_insight', 'anomaly', 'budget_alert', 'period_comparison',
]);

const VALID_SEVERITIES = new Set(['info', 'warning', 'positive']);

async function readSavedInsights(page: Page, scope: 'all' | 'credit_card' = 'all'): Promise<SavedInsightsResult | null> {
  return page.evaluate(selectedScope => {
    const raw = localStorage.getItem('insights-storage');
    const saved = raw ? JSON.parse(raw) as { state?: { results?: Partial<Record<typeof selectedScope, SavedInsightsResult>> } } : null;
    return saved?.state?.results?.[selectedScope] ?? null;
  }, scope);
}

async function waitForInsightsOutcome(page: Page, timeout = 300_000): Promise<SavedInsightsResult> {
  await expect.poll(async () => {
    if (await readSavedInsights(page)) return 'saved';
    const messages = await page.getByRole('alert').allTextContents();
    return messages.some(message => message.trim()) ? 'error' : 'pending';
  }, { timeout }).not.toBe('pending');
  const result = await readSavedInsights(page);
  if (result) return result;
  throw new Error(`Dashboard Insights failed: ${(await page.getByRole('alert').allTextContents())
    .filter(message => message.trim()).join(' | ')}`);
}

async function routeInsightsModel(page: Page, respond: () => unknown[] | { malformedContent: number } | Promise<unknown[]>) {
  await page.route('http://localhost:1234/**', async route => {
    const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type' };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (route.request().url().endsWith('/api/v1/models')) {
      return route.fulfill({ headers, json: { models: [{ key: 'test-model',
        loaded_instances: [{ config: { context_length: 16384 } }] }] } });
    }
    if (route.request().url().endsWith('/v1/models')) {
      return route.fulfill({ headers, json: { data: [{ id: 'test-model' }] } });
    }
    if (route.request().url().endsWith('/v1/chat/completions')) {
      const reply = await respond();
      const content = Array.isArray(reply) ? JSON.stringify({ insights: reply }) : reply.malformedContent;
      return route.fulfill({ headers, json: {
        choices: [{ message: { content }, finish_reason: 'stop' }],
      } });
    }
    return route.abort();
  });
}

test.describe('Insights — controlled model responses', () => {
  test('shows a provider response error without automatically resending generation', async ({ context, page }) => {
    await setupTestContext(context);
    await seedTransactions(context, SAMPLE_TRANSACTIONS);
    let generations = 0;
    await routeInsightsModel(page, () => ++generations === 1 ? { malformedContent: 42 } : []);
    await page.goto('/');
    await page.getByRole('button', { name: /generate insights/i }).click();
    await expect(waitForInsightsOutcome(page, 10_000)).rejects.toThrow('LM Studio returned an invalid response');
    await expect(page.getByRole('alert').filter({ hasText: 'LM Studio returned an invalid response' })).toBeVisible();
    expect(generations).toBe(1);
    await page.getByRole('button', { name: 'Try Again' }).click();
    await expect(page.getByRole('button', { name: /regenerate/i })).toBeVisible();
    expect(generations).toBe(2);
  });

  test('wraps long references and lets keyboard users open and close Explore', async ({ context, page }) => {
    await setupTestContext(context);
    const reference = 'PAYMENTREF0123456789ABCDEFGHIJKLMN987654321000';
    const title = 'The largest purchase made up most of your shopping spending';
    await seedTransactions(context, SAMPLE_TRANSACTIONS.slice(0, 2).map(t => ({ ...t, description: reference })));
    await routeInsightsModel(page, () => [{
      title, description: 'A large single purchase.', type: 'anomaly', severity: 'info',
      evidenceIds: ['purchase-1', 'merchant-1', 'purchase-1', 'spending-total'],
    }]);
    await page.setViewportSize({ width: 390, height: 850 });
    await page.goto('/');
    await page.getByRole('button', { name: /generate insights/i }).click();
    const heading = page.getByRole('heading', { name: title, exact: true });
    await expect(heading).toBeVisible();
    const summary = page.getByText('Explore', { exact: true });
    const sections = page.locator('details section');
    await expect(sections.first()).toBeHidden();
    await summary.focus();
    await page.keyboard.press('Enter');
    await expect(sections.first()).toBeVisible();
    for (const width of [390, 680, 1440]) {
      await page.setViewportSize({ width, height: 850 });
      expect.soft(await heading.evaluate(h => h.scrollWidth - h.clientWidth), 'title at ' + width).toBeLessThanOrEqual(1);
      expect.soft(await sections.evaluateAll(rows => rows.map(row => row.scrollWidth - row.clientWidth)),
        'evidence at ' + width).toEqual([0, 0, 0]);
    }
    await expect(sections.locator('h5')).toHaveText(['Individual recorded purchase 1', reference, 'Recorded net spending']);
    await expect(sections.first()).toContainText('1 Aug 2025');
    await expect(sections.first()).toContainText('₹1,299');
    await expect(sections.nth(1)).toContainText('₹1,749');
    await page.keyboard.press('Space');
    await expect(sections.first()).toBeHidden();
  });

  test('sends billed currency precision to the model and shows the same amount in Explore', async ({ context, page }) => {
    await setupTestContext(context);
    const localCurrency = { code: 'BHD', symbol: 'BD', name: 'Bahraini Dinar' };
    await seedTransactions(context, [
      { ...SAMPLE_TRANSACTIONS[0], amount: 1.234, localCurrency },
      { ...SAMPLE_TRANSACTIONS[1], amount: 0.001, localCurrency },
    ]);
    await routeInsightsModel(page, () => [
      { title: 'Largest purchase', description: 'One recorded purchase.', type: 'anomaly', severity: 'info', evidenceIds: ['purchase-1'] },
      { title: 'Small purchase', description: 'One recorded purchase.', type: 'anomaly', severity: 'info', evidenceIds: ['purchase-2'] },
    ]);
    await page.goto('/');
    const outbound = page.waitForRequest(request => request.method() === 'POST' &&
      new URL(request.url()).pathname === '/v1/chat/completions');
    await page.getByRole('button', { name: /generate insights/i }).click();
    const body = (await outbound).postDataJSON() as { messages: Array<{ role: string; content: string }> };
    const payload = JSON.parse(body.messages.find(message => message.role === 'user')!.content) as {
      currency: string; findings: Array<{ id: string; facts: string[] }>;
    };
    expect(payload.currency).toBe('BHD');
    expect(payload.findings.find(finding => finding.id === 'purchase-1')?.facts).toContain('Purchase amount: 1.234');
    expect(payload.findings.find(finding => finding.id === 'purchase-2')?.facts).toContain('Purchase amount: 0.001');
    await expect(page.getByText('Small purchase', { exact: true })).toBeVisible();
    const details = page.locator('details').filter({ hasText: 'Purchase amount' });
    await expect(details).toHaveCount(2);
    for (const detail of await details.all()) await detail.getByText('Explore', { exact: true }).click();
    await expect(details.locator('dd').nth(0)).toContainText('١٫٢٣٤');
    await expect(details.locator('dd').nth(1)).toContainText('٠٫٠٠١');
  });

  test('recovers from a blocked Insights write and keeps the last saved result', async ({ context, page }) => {
    await setupTestContext(context);
    await seedTransactions(context, SAMPLE_TRANSACTIONS);
    let requests = 0;
    await routeInsightsModel(page, () => [{
      title: `Merchant finding ${++requests}`, description: 'Recorded merchant spending.',
      type: 'merchant_insight', severity: 'info', evidenceIds: ['merchant-1'],
    }]);
    await page.addInitScript(() => {
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key: string, value: string) {
        if (this === localStorage && key === 'insights-storage' && document.body?.dataset.blockInsightsWrite) {
          throw new DOMException('Storage full', 'QuotaExceededError');
        }
        setItem.call(this, key, value);
      };
    });
    await page.goto('/');
    const error = page.getByRole('alert').filter({ hasText: 'Could not save insights in this browser' });
    const cancel = page.getByRole('button', { name: 'Cancel generation' });
    const regenerate = page.getByRole('button', { name: 'Regenerate', exact: true });
    const blockWrites = (block: boolean) => page.evaluate(enabled => {
      if (enabled) document.body.dataset.blockInsightsWrite = 'true';
      else delete document.body.dataset.blockInsightsWrite;
    }, block);

    await blockWrites(true);
    await page.getByRole('button', { name: /generate insights/i }).click();
    await expect(error).toBeVisible();
    await expect(cancel).toHaveCount(0);
    expect(requests).toBe(1);
    expect(await readSavedInsights(page)).toBeNull();

    await blockWrites(false);
    await page.getByRole('button', { name: 'Try Again' }).click();
    await expect(page.getByText('Merchant finding 2', { exact: true })).toBeVisible();
    const previous = await readSavedInsights(page);
    expect(previous?.insights[0].title).toBe('Merchant finding 2');

    await blockWrites(true);
    await regenerate.click();
    await expect(error).toBeVisible();
    await expect(page.getByText('Merchant finding 2', { exact: true })).toBeVisible();
    await expect(page.getByText('Merchant finding 3', { exact: true })).toHaveCount(0);
    await expect(regenerate).toBeEnabled();
    expect(await readSavedInsights(page)).toEqual(previous);
    await page.reload();
    await expect(page.getByText('Merchant finding 2', { exact: true })).toBeVisible();
    await regenerate.click();
    await expect(page.getByText('Merchant finding 4', { exact: true })).toBeVisible();
    expect(requests).toBe(4);
  });

  for (const validEmpty of [true, false]) {
    test(validEmpty ? 'saves a valid empty result' : 'rejects a card citing missing evidence', async ({ context, page }) => {
      await setupTestContext(context);
      await seedTransactions(context, SAMPLE_TRANSACTIONS);
      await routeInsightsModel(page, () => validEmpty ? [] : [{ type: 'category_trend', title: 'Unsupported finding',
        description: 'Cites an unknown fact.', severity: 'info', evidenceIds: ['missing-fact'] }]);
      await page.goto('/');
      await page.getByRole('button', { name: /generate insights/i }).click();
      if (validEmpty) {
        await expect(page.getByRole('button', { name: /regenerate/i })).toBeVisible();
        expect(await readSavedInsights(page)).toMatchObject({
          version: 1, insights: [], rejected: 0, evidence: { scope: 'all' },
        });
      } else {
        await expect(page.getByText(/without valid supporting evidence/i)).toBeVisible();
        expect(await readSavedInsights(page)).toBeNull();
      }
    });
  }

  test('locks the shared card period during generation and preserves results for multiple periods', async ({ context, page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await setupTestContext(context);
    await seedTransactions(context, SAMPLE_TRANSACTIONS);
    let finishFirst!: () => void;
    const firstResponse = new Promise<void>(resolve => { finishFirst = resolve; });
    let finishSecond!: () => void;
    const secondResponse = new Promise<void>(resolve => { finishSecond = resolve; });
    let requests = 0;
    await routeInsightsModel(page, async () => {
      if (++requests === 1) {
        return [{ title: 'Unsupported finding', description: 'Cites an unknown fact.',
          type: 'merchant_insight', severity: 'info', evidenceIds: ['missing-fact'] }];
      }
      if (requests === 2) {
        await firstResponse;
        return [{ title: 'Previous merchant finding', description: 'Recorded merchant spending.',
          type: 'merchant_insight', severity: 'info', evidenceIds: ['merchant-1'] },
        { title: 'Unsupported finding', description: 'Cites an unknown fact.',
          type: 'merchant_insight', severity: 'info', evidenceIds: ['missing-fact'] }];
      }
      await secondResponse;
      return [];
    });

    await page.goto('/credit-cards');
    const cardInsights = () => page.getByRole('tab', { name: 'AI Insights', exact: true }).click();
    const cards = () => page.getByRole('tab', { name: 'Cards', exact: true }).click();
    const generate = page.getByRole('button', { name: /^generate insights$/i });
    const regenerate = page.getByRole('button', { name: 'Regenerate insights', exact: true });
    const cancel = page.getByRole('button', { name: 'Cancel generation', exact: true });
    const progress = page.getByText('Card insights are still generating for 2025-06-01 to 2025-08-31.');
    const emptyResult = page.getByText('The supplied records did not support additional insights.');
    const pickLength = async (name: string) => {
      await page.getByRole('combobox', { name: 'Period length' }).click();
      await page.getByRole('option', { name, exact: true }).click();
    };
    const month = page.getByRole('combobox', { name: 'Ending month' });
    const length = page.getByRole('combobox', { name: 'Period length' });
    await cards();
    const originalMonth = await month.boundingBox();
    const originalLength = await length.boundingBox();
    expect(originalMonth).not.toBeNull();
    expect(originalLength).not.toBeNull();
    await cardInsights();
    const action = await generate.boundingBox();
    expect(action).not.toBeNull();
    expect(action!.height).toBe(44);
    expect(action!.y).toBe(originalMonth!.y);
    expect(action!.x + action!.width).toBeLessThan(originalMonth!.x);
    expect(await month.boundingBox()).toEqual(originalMonth);
    expect(await length.boundingBox()).toEqual(originalLength);
    await generate.click();
    const failure = page.getByText(/without valid supporting evidence/i);
    await expect(failure).toBeVisible();
    const retry = page.getByRole('button', { name: 'Try again' });
    expect(await retry.boundingBox()).toEqual(action);
    const errorPosition = await failure.boundingBox();
    expect(errorPosition?.x).toBe(action!.x);
    expect(errorPosition?.y).toBe(action!.y + action!.height + 8);
    await retry.click();
    await expect.poll(() => requests).toBe(2);
    expect(await cancel.boundingBox()).toEqual(action);
    const progressPosition = await progress.boundingBox();
    expect(progressPosition?.x).toBe(action!.x);
    expect(progressPosition?.y).toBe(action!.y + action!.height + 8);
    expect(await month.boundingBox()).toEqual(originalMonth);
    expect(await length.boundingBox()).toEqual(originalLength);
    await cards();
    await expect(cancel).toHaveCount(0);
    expect(await month.boundingBox()).toEqual(originalMonth);
    await expect(page.getByRole('combobox', { name: 'Ending month' })).toBeDisabled();
    await expect(page.getByRole('combobox', { name: 'Period length' })).toBeDisabled();
    await page.getByRole('group', { name: 'Spending period selectors locked while insights generate' }).focus();
    await expect(page.getByRole('tooltip')).toContainText('You can change the period once insights finish generating or you cancel.');
    await page.keyboard.press('Escape');
    await cardInsights();
    await expect(progress).toBeVisible();

    await page.getByRole('navigation').getByRole('button', { name: 'Dashboard', exact: true }).click();
    await expect(generate).toBeDisabled();
    await expect(page.getByText('Card insights are still generating for 2025-06-01 to 2025-08-31.')).toBeVisible();
    await page.getByRole('navigation').getByRole('button', { name: 'Credit Cards', exact: true }).click();
    await cards();
    await expect(page.getByRole('combobox', { name: 'Period length' })).toBeDisabled();
    await cardInsights();
    await expect(progress).toBeVisible();
    expect(requests).toBe(2);

    await cards();
    finishFirst();
    await expect.poll(async () => (await readSavedInsights(page, 'credit_card'))?.evidence.start).toBe('2025-06-01');
    await expect(page.getByRole('combobox', { name: 'Ending month' })).toBeEnabled();
    await pickLength('12 months');
    await cardInsights();
    const regenerateSelected = page.getByRole('button', { name: 'Regenerate for selected period' });
    const previousFinding = page.getByText('Previous merchant finding', { exact: true });
    const periodNotice = page.getByRole('status').filter({ hasText: 'Showing insights from a different period' });
    await expect(periodNotice).toContainText('These insights cover 1 Jun 2025 – 31 Aug 2025.');
    await expect(periodNotice).toContainText('Select Regenerate for selected period to update them.');
    const noticePosition = await periodNotice.boundingBox();
    expect(noticePosition!.y).toBeGreaterThan((await regenerateSelected.boundingBox())!.y);
    expect(noticePosition!.y + noticePosition!.height).toBeLessThan((await page.getByText('AI Spending Insights', { exact: true }).boundingBox())!.y);
    await expect(page.getByText(/unsupported model entr/i)).toHaveCount(0);
    await expect(previousFinding).toBeVisible();
    await page.getByText('Explore', { exact: true }).click();
    await expect(page.getByText('1 Jun 2025 – 31 Aug 2025', { exact: true })).toBeVisible();
    expect(requests).toBe(2);
    await regenerateSelected.click();
    await expect(page.getByText('Card insights are still generating for 2024-09-01 to 2025-08-31.')).toBeVisible();
    await expect(periodNotice).not.toContainText('Select Regenerate');
    await expect(previousFinding).toBeVisible();
    finishSecond();
    await expect(emptyResult).toBeVisible();
    await expect(periodNotice).toHaveCount(0);
    await expect(previousFinding).toHaveCount(0);
    expect(requests).toBe(3);
    expect((await readSavedInsights(page, 'credit_card'))?.evidence.start).toBe('2024-09-01');
    await pickLength('3 months');
    await expect(previousFinding).toBeVisible();
    await expect(regenerate).toBeEnabled();
    expect(requests).toBe(3);

    await page.setViewportSize({ width: 680, height: 850 });
    const narrowMonth = await month.boundingBox();
    const narrowLength = await length.boundingBox();
    expect(narrowMonth).not.toBeNull();
    expect(narrowLength).not.toBeNull();
    expect((await regenerate.boundingBox())!.y).toBeGreaterThan(narrowLength!.y + narrowLength!.height);
    await cards();
    expect(await month.boundingBox()).toEqual(narrowMonth);
    expect(await length.boundingBox()).toEqual(narrowLength);
  });
});

test.describe('Insights — Live LLM', () => {
  test.describe.configure({ mode: 'serial' });

  test('generates insights with valid structure referencing actual data', async ({ context, page }) => {
    skipIfNoLiveLLM();
    test.setTimeout(LLM_TEST_TIMEOUT);
    await clearAllStorage(context);
    await seedLiveLLMSettings(context);
    await seedTransactions(context, SAMPLE_TRANSACTIONS);

    const t0 = Date.now();

    await page.goto('/');
    console.log(`[insights] goto: ${elapsedSince(t0)}`);

    // Find and click the generate insights button
    const generateBtn = page.getByRole('button', { name: /generate insights/i });
    await expect(generateBtn).toBeVisible({ timeout: 10_000 });
    await generateBtn.click();
    console.log(`[insights] clicked generate: ${elapsedSince(t0)}`);

    const result = await waitForInsightsOutcome(page);
    console.log(`[insights] insights appeared: ${elapsedSince(t0)}`);
    expect(result).toMatchObject({
      version: 1,
      evidence: { scope: 'all', start: '2025-08-01', end: '2025-08-15', observedRows: 15, currencyCode: 'INR' },
    });
    expect(result.identity).toBeTruthy();
    expect(result.identity).toBe(result.evidence.identity);
    expect(Array.isArray(result.insights)).toBe(true);
    // This seeded scenario must exercise at least one visible card. A valid
    // empty answer has its own controlled test above.
    expect(result.insights.length).toBeGreaterThan(0);
    expect(result.insights.length).toBeLessThanOrEqual(5);
    const evidenceIds = new Set(result.evidence.findings.map(finding => finding.id));
    expect(evidenceIds).toContain('spending-total');
    // Fourteen purchases total ₹30,119. The salary credit is not spending.
    expect(result.evidence.findings.find(f => f.id === 'spending-total')?.display?.measures)
      .toContainEqual({ label: 'Net spending', value: 30119, unit: 'currency' });
    const details = page.locator('details').filter({ has: page.getByText('Explore', { exact: true }) });
    await expect(details).toHaveCount(result.insights.length);
    for (const [index, insight] of result.insights.entries()) {
      expect(VALID_INSIGHT_TYPES.has(insight.type)).toBe(true);
      expect(VALID_SEVERITIES.has(insight.severity)).toBe(true);
      expect(insight.title.trim()).not.toBe('');
      expect(insight.description.trim()).not.toBe('');
      expect(insight.evidenceIds?.length).toBeGreaterThan(0);
      expect(insight.evidenceIds?.every(id => evidenceIds.has(id))).toBe(true);
      const detail = details.nth(index);
      const card = detail.locator('xpath=ancestor::*[@data-slot="card"][1]');
      await expect(card.getByRole('heading', { level: 4 })).toHaveText(insight.title);
      await expect(card.getByText(insight.description, { exact: true }).first()).toBeVisible();
      await detail.locator('summary').click();
      const sections = detail.locator('section');
      const ids = [...new Set(insight.evidenceIds)];
      await expect(sections).toHaveCount(ids.length);
      for (const [position, id] of ids.entries()) {
        const finding = result.evidence.findings.find(f => f.id === id);
        if (!finding?.display) throw new Error('Missing figures for ' + id);
        const section = sections.nth(position);
        await expect(section).toBeVisible();
        await expect(section.locator('h5')).toHaveText(finding.label);
        const dates = [...new Set([finding.start, finding.end])].map(day =>
          new Date(day).toLocaleDateString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' }));
        await expect(section).toContainText(dates.join(' – '));
        await expect(section.locator('dt')).toHaveText(finding.display.measures.map(m => m.label));
        await expect(section.locator('dd')).toHaveText(finding.display.measures.map(m => {
          if (m.unit === 'percent') return m.value.toFixed(1) + '%';
          if (m.unit === 'count') return String(m.value);
          return m.value.toLocaleString('en-IN', { style: 'currency', currency: 'INR',
            minimumFractionDigits: Number.isInteger(m.value) ? 0 : 2 });
        }));
      }
    }

    console.log(`[insights] ${result.insights.length} valid insights, total: ${elapsedSince(t0)}`);
  });

});

test('without transactions, dashboard shows the empty state without generating insights', async ({ context, page }) => {
  await setupTestContext(context);
  let generations = 0;
  await routeInsightsModel(page, () => { generations++; return []; });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /welcome to finsight/i })).toBeVisible();
  await expect(page.getByText(/ai spending insights|generate insights/i)).toHaveCount(0);
  expect(generations).toBe(0);
});
