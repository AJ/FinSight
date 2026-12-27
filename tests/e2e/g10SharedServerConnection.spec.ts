import { test, expect, type Page } from '@playwright/test';
import { mockCategorizationAPI, setupTestContext } from './helpers/e2eHelpers';
import { clearAllStorage } from '@tests/utils/storageHelpers';

const remote = 'http://127.attacker.com:1234';
const failingLocal = 'http://localhost:1235';

async function savedRuntime(page: Page) {
  return page.evaluate(() => {
    const state = JSON.parse(localStorage.getItem('settings-storage') || '{}').state || {};
    return { provider: state.llmProvider, url: state.llmServerUrl, model: state.llmModel };
  });
}

test('Onboarding validates and confirms the same remote URL before any request or settings write', async ({ context, page }) => {
  await clearAllStorage(context);
  let remoteRequests = 0;
  await page.route(`${remote}/**`, async route => { remoteRequests++; await route.abort(); });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Welcome to FinSight' })).toBeVisible();
  await page.getByText('LM Studio').first().click();
  const input = page.getByRole('textbox', { name: 'Server URL' });
  await input.fill('ftp://invalid.example');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.getByText('Only HTTP and HTTPS protocols are allowed')).toBeVisible();
  expect(remoteRequests).toBe(0);

  await input.fill(remote);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const warning = page.getByRole('dialog', { name: 'Remote Server Warning' });
  await expect(warning).toBeVisible();
  expect(remoteRequests).toBe(0);
  const before = await savedRuntime(page);
  await warning.getByRole('button', { name: 'Cancel' }).click();
  await expect(warning).toHaveCount(0);
  expect(await savedRuntime(page)).toEqual(before);
  expect(remoteRequests).toBe(0);

  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(warning).toBeVisible();
  await warning.getByRole('button', { name: 'I Trust This Server' }).click();
  await expect(page.getByText(/Cannot reach LM Studio/)).toBeVisible();
  expect(await savedRuntime(page)).toEqual(before);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('confirmedRemoteLlmUrls') || '[]'))).toEqual([]);
});

for (const surface of ['Settings', 'Import'] as const) {
  test(`${surface} keeps the saved server when an entered local candidate fails`, async ({ context, page }) => {
    await setupTestContext(context);
    await mockCategorizationAPI(context);
    await context.route(`${failingLocal}/**`, async route => route.fulfill({ status: 503, json: { error: 'offline' } }));
    if (surface === 'Settings') {
      await page.goto('/settings');
    } else {
      await page.goto('/');
      await page.getByRole('button', { name: 'Upload Statement', exact: true }).click();
      const upload = page.getByRole('dialog', { name: 'Upload Statement', exact: true });
      const input = upload.getByPlaceholder('http://localhost:1234', { exact: true });
      await expect(upload.getByText('AI Connected', { exact: true })).toBeVisible();
      await upload.getByRole('button', { name: 'Show AI connection settings' }).click();
      await expect(input).toBeVisible();
    }
    const before = await savedRuntime(page);
    const scope = surface === 'Settings' ? page : page.getByRole('dialog', { name: 'Upload Statement', exact: true });
    const input = surface === 'Settings'
      ? scope.getByRole('textbox', { name: 'Server URL' })
      : scope.getByPlaceholder('http://localhost:1234', { exact: true });
    await input.fill(failingLocal);
    await scope.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(scope.getByText(/Cannot reach LM Studio/)).toBeVisible();
    expect(await savedRuntime(page)).toEqual(before);
  });
}

async function openUpload(page: Page) {
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  return page.getByRole('dialog', { name: 'Upload Statement', exact: true });
}

async function expandUpload(page: Page) {
  const upload = await openUpload(page);
  await upload.getByRole('button', { name: 'Show AI connection settings' }).click();
  return upload;
}

const saved = 'http://localhost:1234';
const replacement = 'http://localhost:1236';
async function useReplacement(page: Page) {
  await page.route(replacement + '/**', route => route.fulfill({
    json: route.request().url().endsWith('/api/v1/models')
      ? { models: [{ key: 'other', loaded_instances: [{ config: { context_length: 16384 } }] }] }
      : { data: [{ id: 'other' }] },
  }));
}

for (const destination of [saved, replacement]) {
  test('only sends statement data to the resolved destination ' + destination, async ({ context, page }) => {
    await setupTestContext(context);
    await mockCategorizationAPI(context);
    await useReplacement(page);
    const posts: string[] = [];
    await page.route('**/v1/chat/completions', route => {
      posts.push(new URL(route.request().url()).origin);
      return route.fulfill({ status: 400, json: { error: 'Controlled rejection' } });
    });
    let reply!: () => void;
    const held = new Promise<void>(resolve => { reply = resolve; });
    await page.route(failingLocal + '/**', async route => {
      await held;
      await route.fulfill({ status: 503 });
    });
    await page.goto('/');
    const upload = await expandUpload(page);
    const address = upload.getByRole('textbox', { name: 'Server URL' });
    const connect = upload.getByRole('button', { name: 'Connect', exact: true });
    const picker = upload.locator('#file-upload');
    await expect(picker).toHaveCount(1);
    await address.fill(failingLocal);
    await expect(picker).toHaveCount(0);
    const sent = page.waitForRequest(failingLocal + '/v1/models');
    await connect.click();
    await sent;
    await expect(picker).toHaveCount(0);
    reply();
    await expect(upload.getByText(/Cannot reach/)).toBeVisible();
    await expect(picker).toHaveCount(0);
    expect(posts).toEqual([]);
    await expect(upload.getByText(/LM Studio · http:.*1234 · test-model/)).toBeVisible();
    if (destination === saved) {
      await upload.getByRole('button', { name: 'Use saved connection' }).click();
    } else {
      await address.fill(destination);
      await connect.click();
    }
    await expect(address).toHaveValue(destination);
    await expect(upload.getByRole('combobox', { name: 'Model' })).toContainText(destination === saved ? 'test-model' : 'other');
    await picker.setInputFiles('tests/fixtures/import-bank-statement.pdf');
    await page.locator('#bank-statement').click();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(upload.getByRole('alert').filter({ hasText: /error:/i })).toBeVisible({ timeout: 25000 });
    expect([...new Set(posts)]).toEqual([destination]);
    if (destination === replacement) {
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('settings-storage')!).state.llmModelContextLength)).toBe(16384);
    }
  });
}

for (const failure of ['offline', 'empty']) {
  test('discards a previous model list on refresh when ' + failure, async ({ context, page }) => {
    await setupTestContext(context);
    await mockCategorizationAPI(context);
    await page.goto('/settings');
    const refresh = page.getByRole('button', { name: 'Refresh models' });
    await expect(refresh).toBeVisible();
    let count = 0;
    await page.route(saved + '/v1/models', route => {
      count++;
      return route.fulfill({ status: failure === 'offline' ? 503 : 200, json: { data: [] } });
    });
    await refresh.click();
    const message = failure === 'offline' ? /Cannot reach LM Studio/ : /no models are available/i;
    await expect(page.getByText(message)).toBeVisible();
    await expect(page.getByText('Disconnected', { exact: true })).toHaveCount(failure === 'offline' ? 1 : 0);
    await expect(page.getByText('Quick Start', { exact: true })).toHaveCount(failure === 'offline' ? 1 : 0);
    await expect(page.getByText(/Connect to LM Studio first/)).toHaveCount(0);
    await expect(page.locator('#model-select')).toHaveCount(0);
    const upload = await openUpload(page);
    await expect(upload.getByText(message)).toBeVisible();
    await expect(upload.getByRole('combobox', { name: 'Model' })).toHaveCount(0);
    expect(count).toBe(1);
  });
}

for (const timing of ['idle', 'refreshing', 'editing']) {
  test('synchronizes a verified switch while Settings is ' + timing, async ({ context, page }) => {
    await setupTestContext(context);
    await mockCategorizationAPI(context);
    await useReplacement(page);
    await page.goto('/settings');
    await expect(page.locator('#model-select')).toContainText('test-model');
    const address = page.locator('#llm-url');
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    if (timing === 'refreshing') {
      await page.route(saved + '/v1/models', async route => { await held; await route.fulfill({ json: { data: [{ id: 'obsolete' }] } }); });
      const sent = page.waitForRequest(saved + '/v1/models');
      await page.getByRole('button', { name: 'Refresh models' }).click();
      await sent;
    }
    if (timing === 'editing') await address.fill(failingLocal);
    const upload = await openUpload(page);
    try {
      if (timing !== 'refreshing') await upload.getByRole('button', { name: 'Show AI connection settings' }).click();
      await upload.getByRole('textbox', { name: 'Server URL' }).fill(replacement);
      await upload.getByRole('button', { name: 'Connect', exact: true }).click();
      await expect(upload.getByRole('combobox', { name: 'Model' })).toContainText('other');
      await upload.getByRole('button', { name: 'Close upload dialog' }).click();
      await expect(upload).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Connect', exact: true })).toBeEnabled();
      if (timing === 'refreshing') {
        // The second endpoint is requested only after the adapter has consumed the held reply.
        const metadata = page.waitForResponse(saved + '/api/v1/models');
        release();
        expect((await metadata).ok()).toBe(true);
        await page.evaluate(() => new Promise<void>(resolve =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      }
      await expect(address).toHaveValue(timing === 'editing' ? failingLocal : replacement);
      if (timing !== 'editing') await expect(page.locator('#model-select')).toContainText('other');
      expect(await savedRuntime(page)).toMatchObject({ url: replacement, model: 'other' });
    } finally { release(); }
  });
}

test('a rejected settings write leaves the previous server active', async ({ page, context }) => {
  await setupTestContext(context);
  await mockCategorizationAPI(context);
  await useReplacement(page);
  await page.goto('/');
  const upload = await expandUpload(page);
  const before = await savedRuntime(page);
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === 'settings-storage') throw new DOMException('Quota exceeded', 'QuotaExceededError');
      write.call(this, key, value);
    };
  });
  await upload.getByLabel('Server URL').fill(replacement);
  await upload.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(upload.getByText(/couldn’t save the new settings/)).toBeVisible();
  expect(await savedRuntime(page)).toEqual(before);
  await expect(upload.locator('#file-upload')).toHaveCount(0);
  await upload.getByRole('button', { name: 'Use saved connection' }).click();
  await expect(upload.getByLabel('Server URL')).toHaveValue(saved);
  await expect(upload.getByRole('combobox', { name: 'Model' })).toContainText('test-model');
});

for (const height of [720, 768]) {
  test('keeps the upload close control accessible after a failed connection at height ' + height, async ({ context, page }) => {
    await setupTestContext(context);
    await mockCategorizationAPI(context);
    await page.setViewportSize({ width: 1280, height });
    await page.goto('/');
    const upload = await expandUpload(page);
    await page.route(saved + '/**', route => route.fulfill({ status: 503 }));
    await upload.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(upload.getByText(/Cannot reach LM Studio/)).toBeVisible();
    const close = upload.getByRole('button', { name: 'Close upload dialog' });
    await expect(close).toBeInViewport({ ratio: 1 });
    await upload.getByText(/Supports PDF/).scrollIntoViewIfNeeded();
    await expect(upload.getByText(/Supports PDF/)).toBeInViewport();
    await expect(close).toBeInViewport({ ratio: 1 });
    await close.focus();
    await page.keyboard.press('Enter');
    await expect(upload).toHaveCount(0);
  });
}

test('Settings keeps a manually chosen model and its capacity without generating a calibration request', async ({ page, context }) => {
  await setupTestContext(context);
  const posts: string[] = [];
  await page.route(saved + '/**', route => {
    const request = route.request();
    if (request.method() === 'POST') posts.push(request.url());
    const models = ['first', 'second'].map((key, i) => ({
      key, type: 'llm', loaded_instances: [{ config: { context_length: i ? 16384 : 8192 } }],
    }));
    return route.fulfill({ json: request.url().includes('/api/v1/models')
      ? { models } : { data: models.map(({ key }) => ({ id: key })) } });
  });
  await page.goto('/settings');
  const model = page.locator('#model-select');
  await expect(model).toContainText('first');
  await model.click();
  await page.getByRole('option', { name: 'second' }).click();
  await expect(model).toContainText('second');
  await page.reload();
  await expect(model).toContainText('second');
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('settings-storage')!).state))
    .toMatchObject({ llmModel: 'second', llmModelContextLength: 16384 });
  expect(posts).toEqual([]);
  await page.locator('#llm-url').fill('http://localhost:1235');
  await expect(page.getByText('Connect to see the available models.')).toBeVisible();
  await expect(page.getByText(/No models found|Disconnected/)).toHaveCount(0);
});

test('Settings distinguishes an embedding-only catalog from an unreachable server', async ({ page, context }) => {
  await setupTestContext(context);
  await page.route(saved + '/**', route => route.fulfill({ json: route.request().url().includes('/api/v1/models')
    ? { models: [{ key: 'vectors', type: 'embedding' }] } : { data: [{ id: 'vectors' }] } }));
  await page.goto('/settings');
  await expect(page.getByText(/Connected to LM Studio, but no language models are available/)).toBeVisible();
  await expect(page.getByText(/Disconnected|Quick Start|No models found/)).toHaveCount(0);
  await expect(page.locator('#model-select')).toHaveCount(0);
});
