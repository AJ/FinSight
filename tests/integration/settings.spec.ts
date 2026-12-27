import { test, expect } from '@playwright/test';
import { setupTestContext, mockCategorizationAPI } from '../e2e/helpers/e2eHelpers';

test.describe('Settings page', () => {
  test.beforeEach(async ({ context }) => {
    await setupTestContext(context);
    await mockCategorizationAPI(context);
  });

  test('renders with current settings', async ({ page }) => {
    await page.goto('/settings');
    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Server URL' })).toHaveValue('http://localhost:1234');
    await expect(page.getByRole('combobox', { name: 'Model' })).toContainText('test-model');
  });

  test('shows LLM provider configuration', async ({ page }) => {
    await page.goto('/settings');
    await expect(page.locator('#provider-select')).toContainText('LM Studio');
  });

  test('shows currency selector', async ({ page }) => {
    await page.goto('/settings');
    // Currency UI must be present — this is a core setting
    await expect(page.locator('#currency')).toBeVisible();
  });

  test('clear all data button exists and is destructive variant', async ({ page }) => {
    await page.goto('/settings');
    const clearBtn = page.getByRole('button', { name: /clear.*data|reset|delete.*all/i });
    await expect(clearBtn).toBeVisible({ timeout: 5000 });
    // Must be a destructive/danger-styled button
    const classes = await clearBtn.getAttribute('class');
    expect(classes).toMatch(/destructive|danger|red/i);
  });

  test('connection status shows for configured provider', async ({ page }) => {
    await page.goto('/settings');
    await expect(page.getByRole('button', { name: 'Refresh models' })).toBeEnabled();
    await expect(page.getByText('Connected', { exact: true }).first()).toBeVisible();
  });

  test('shows the first model catalog when native metadata discovery fails', async ({ page }) => {
    const requests: string[] = [];
    await page.route('http://localhost:1234/**', route => {
      const path = new URL(route.request().url()).pathname;
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204,
        headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type' } });
      requests.push(path);
      if (path === '/v1/models') return route.fulfill({ json: { data: [{ id: 'compat-model' }] },
        headers: { 'Access-Control-Allow-Origin': '*' } });
      if (path === '/api/v1/models') return route.fulfill({ status: 503, body: 'Metadata unavailable',
        headers: { 'Access-Control-Allow-Origin': '*' } });
      return route.abort();
    });
    await page.goto('/settings');
    await expect(page.getByText('Connected', { exact: true }).first()).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Model' })).toContainText('compat-model');
    expect(requests.filter(path => path === '/v1/models')).toHaveLength(1);
    expect(requests.filter(path => path === '/api/v1/models')).toHaveLength(1);
  });

  test('remote URL warning for non-localhost', async ({ page }) => {
    await page.goto('/settings');

    const urlInput = page.getByPlaceholder(/url|localhost/i).or(page.locator('input[type="url"]').first());
    await expect(urlInput).toBeVisible({ timeout: 5000 });
    await urlInput.clear();
    await urlInput.fill('http://remote-server.com:1234');

    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    const warning = page.getByRole('dialog', { name: 'Remote Server Warning' });
    await expect(warning).toBeVisible();
    await expect(warning).toContainText('http://remote-server.com:1234');
    await warning.getByRole('button', { name: 'Cancel' }).click();
    await expect(warning).toHaveCount(0);
  });
});
