import { test, expect } from '@playwright/test';
import { setupTestContext, mockCategorizationAPI } from './helpers/e2eHelpers';

const lookalikeUrl = 'http://127.attacker.com:1234';

test.beforeEach(async ({ context }) => {
  await setupTestContext(context);
  await mockCategorizationAPI(context);
});

test('Settings warns before connecting to a DNS name that resembles loopback', async ({ page }) => {
  await page.goto('/settings');
  await page.getByRole('textbox', { name: 'Server URL' }).fill(lookalikeUrl);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();

  await expect(page.getByRole('dialog', { name: 'Remote Server Warning' })).toBeVisible();
});

test('Import connection warns before connecting to a DNS name that resembles loopback', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Upload Statement', exact: true }).click();
  const upload = page.getByRole('dialog', { name: 'Upload Statement', exact: true });
  const server = upload.getByPlaceholder('http://localhost:1234', { exact: true });
  await expect(upload.getByText('AI Connected', { exact: true })).toBeVisible();
  await upload.getByRole('button', { name: 'Show AI connection settings' }).click();
  await expect(server).toBeVisible();
  await server.fill(lookalikeUrl);
  await upload.getByRole('button', { name: 'Connect', exact: true }).click();

  await expect(page.getByRole('dialog', { name: 'Remote Server Warning' })).toBeVisible();
});
