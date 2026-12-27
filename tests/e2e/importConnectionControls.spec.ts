import { test, expect } from '@playwright/test';
import { setupTestContext, mockCategorizationAPI } from './helpers/e2eHelpers';
const remote = 'http://192.168.1.77:1234';
for (const outcome of ['cancel', 'error'] as const) {
  test(`processing locks all AI connection settings and restores them after ${outcome}`, async ({ context, page }) => {
    await setupTestContext(context);
    await mockCategorizationAPI(context);
    let release: () => void = () => { throw new Error('No held request'); };
    const held = new Promise<void>(resolve => { release = resolve; });
    let requestStarted = false;
    await page.route('**/v1/chat/completions', async route => {
      requestStarted = true;
      await held;
      if (outcome === 'cancel') await route.abort();
      else await route.fulfill({ status: 400, json: { error: 'Controlled extraction failure' } });
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Upload Statement', exact: true }).click();
    const upload = page.getByRole('dialog', { name: 'Upload Statement', exact: true });
    const compact = upload.getByText('AI Connected', { exact: true }).locator('..');
    await expect(compact.getByRole('combobox')).toBeEnabled();
    await upload.getByRole('button', { name: 'Show AI connection settings' }).click();
    const server = upload.getByPlaceholder('http://localhost:1234', { exact: true });
    await expect(server).toBeEnabled();
    await expect(upload.getByRole('combobox')).toHaveCount(2);
    const provider = upload.getByRole('combobox', { name: 'Provider' });
    const model = upload.getByRole('combobox', { name: 'Model' });
    await expect(provider).toHaveText('LM Studio');
    await expect(model).toContainText('test-model');
    const settingsBefore = await page.evaluate(() => {
      const settings = JSON.parse(localStorage.getItem('settings-storage') || '{}').state;
      return { llmProvider: settings.llmProvider, llmServerUrl: settings.llmServerUrl, llmModel: settings.llmModel };
    });
    try {
      await upload.locator('#file-upload').setInputFiles('tests/fixtures/import-bank-statement.pdf');
      await page.locator('#bank-statement').click();
      await page.getByRole('button', { name: 'Continue', exact: true }).click();
      await expect.poll(() => requestStarted).toBe(true);
      await expect(server).toBeDisabled();
      await expect(upload.getByRole('button', { name: 'Connect', exact: true })).toBeDisabled();
      await expect(provider).toBeDisabled();
      await expect(model).toBeDisabled();
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('settings-storage') || '{}').state)).toMatchObject(settingsBefore);
      if (outcome === 'cancel') {
        await page.getByRole('button', { name: 'Close upload dialog', exact: true }).click();
        await page.getByRole('button', { name: 'Yes, Cancel', exact: true }).click();
        await expect(upload).toHaveCount(0);
        release();
        await page.getByRole('button', { name: 'Upload Statement', exact: true }).click();
        await expect(compact.getByRole('combobox')).toBeEnabled();
        await upload.getByRole('button', { name: 'Show AI connection settings' }).click();
      } else {
        release();
        await expect(upload.getByRole('alert').filter({ hasText: /error:/i })).toBeVisible({ timeout: 60000 });
      }
      await expect(server).toBeEnabled();
      await expect(upload.getByRole('button', { name: 'Connect', exact: true })).toBeEnabled();
      await expect(provider).toBeEnabled();
      await expect(model).toBeEnabled();
      await expect(provider).toHaveText('LM Studio');
      await expect(model).toContainText(settingsBefore.llmModel);
      await expect(server).toHaveValue(settingsBefore.llmServerUrl);
      expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('settings-storage') || '{}').state)).toMatchObject(settingsBefore);
    } finally {
      release();
    }
  });
}
declare global { interface Window { a17PolicyViolations?: { directive: string; uri: string }[] } }
for (const choice of ['cancel', 'once', 'remember'] as const) {
  test(`real remote-server validation and trust: ${choice}`, async ({ context, page, baseURL }) => {
    await setupTestContext(context);
    await context.grantPermissions(['local-network-access'], { origin: new URL(baseURL!).origin });
    await context.addInitScript(() => {
      if (localStorage.getItem('a17-connection-seeded')) return;
      localStorage.setItem('settings-storage', JSON.stringify({ state: { llmProvider: 'lmstudio', llmServerUrl: '', llmModel: null }, version: 1 }));
      localStorage.setItem('a17-connection-seeded', 'true');
    });
    let remoteRequests = 0;
    await page.route(remote + '/**', async route => {
      remoteRequests++;
      if (route.request().url().endsWith('/api/v1/models')) await route.fulfill({ json: { models: [] } });
      else if (route.request().url().endsWith('/v1/models')) await route.fulfill({ json: { data: [{ id: 'remote-test-model', object: 'model' }] } });
      else throw new Error('Unexpected remote request ' + route.request().url());
    });
    await page.goto('/'); await page.getByRole('button', { name: 'Upload Statement', exact: true }).click();
    await page.evaluate(() => {
      window.a17PolicyViolations = [];
      document.addEventListener('securitypolicyviolation', event => window.a17PolicyViolations?.push({ directive: event.effectiveDirective, uri: event.blockedURI }));
    });
    await page.getByPlaceholder('http://localhost:1234', { exact: true }).fill(remote);
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    const warning = page.getByRole('dialog', { name: 'Remote Server Warning' });
    await expect(warning).toBeVisible(); expect(remoteRequests).toBe(0);
    if (choice === 'cancel') {
      await warning.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(warning).toHaveCount(0); expect(remoteRequests).toBe(0);
    } else {
      if (choice === 'remember') await warning.getByLabel("Don't show again for this URL", { exact: true }).click();
      await warning.getByRole('button', { name: 'I Trust This Server', exact: true }).click();
      await expect(warning).toHaveCount(0);
      // The existing production CSP blocks LAN endpoints. Its redesign is explicitly
      // deferred; do not bypass it or report a fabricated successful LAN connection.
      await expect.poll(() => page.evaluate(() => window.a17PolicyViolations?.some(event => event.directive === 'connect-src' && event.uri.startsWith('http://192.168.1.77:1234')))).toBe(true);
      await expect(page.getByText('Failed', { exact: true })).toBeVisible();
      await expect(page.getByText('Connected', { exact: true })).toHaveCount(0);
      expect(remoteRequests).toBe(0);
    }
    const trusted = await page.evaluate(() => JSON.parse(localStorage.getItem('confirmedRemoteLlmUrls') || '[]'));
    expect(trusted).toEqual(choice === 'remember' ? [remote] : []);
    await page.reload();
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('confirmedRemoteLlmUrls') || '[]'))).toEqual(trusted);
    await page.getByRole('button', { name: 'Upload Statement', exact: true }).click();
    await page.getByRole('textbox', { name: 'Server URL' }).fill(remote);
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    if (choice === 'remember') {
      await expect(page.getByText(/Cannot reach LM Studio/)).toBeVisible();
      await expect(warning).toHaveCount(0);
    } else {
      await expect(warning).toBeVisible();
      await expect(warning.getByRole('checkbox')).not.toBeChecked();
    }
    expect(remoteRequests).toBe(0);
  });
}
test('a late auto-connect response cannot replace the newly selected local server or model', async ({ context, page }) => {
  await setupTestContext(context);
  await context.addInitScript(() => localStorage.setItem('settings-storage', JSON.stringify({ state: {
    llmProvider: 'lmstudio', llmServerUrl: 'http://localhost:1234', llmModel: null,
  }, version: 1 })));
  let release: () => void = () => { throw new Error('Not held'); };
  const held = new Promise<void>(resolve => { release = resolve; });
  let oldRequests = 0; let oldFinished = false;
  await page.route('http://localhost:1234/**', async route => {
    oldRequests++;
    if (route.request().url().endsWith('/v1/models')) await held;
    await route.fulfill({ json: route.request().url().endsWith('/api/v1/models') ? { models: [] } : { data: [{ id: 'old-server-model' }] } });
    if (route.request().url().endsWith('/api/v1/models')) oldFinished = true;
  });
  await page.route('http://localhost:1235/**', async route => {
    await route.fulfill({ json: route.request().url().endsWith('/api/v1/models') ? { models: [] } : { data: [{ id: 'new-server-model' }] } });
  });
  await page.goto('/'); await page.getByRole('button', { name: 'Upload Statement', exact: true }).click();
  await expect.poll(() => oldRequests).toBeGreaterThan(0);
  await page.getByPlaceholder('http://localhost:1234', { exact: true }).fill('http://localhost:1235');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.getByText('AI Connected', { exact: true })).toBeVisible();
  const settings = () => page.evaluate(() => JSON.parse(localStorage.getItem('settings-storage') || '{}').state);
  expect(await settings()).toMatchObject({ llmServerUrl: 'http://localhost:1235', llmModel: 'new-server-model' });
  release(); await expect.poll(() => oldFinished).toBe(true);
  // Wait for a browser frame after the old request's completion handlers run.
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  expect(await settings()).toMatchObject({ llmServerUrl: 'http://localhost:1235', llmModel: 'new-server-model' });
  await expect(page.getByRole('combobox')).toContainText('new-server-model');
});
