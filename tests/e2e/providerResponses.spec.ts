import { test, expect } from '@playwright/test';
import { clearAllStorage } from '../utils/storageHelpers';

test('Onboarding explains why an embedding-only server cannot be used, then offers a language model', async ({ page, context }) => {
  await clearAllStorage(context);
  let includeChat = false;
  await page.route('http://localhost:1234/**', async route => {
    const models = [{ key: 'vectors', type: 'embedding' },
      ...(includeChat ? [{ key: 'chat-model', type: 'llm' }] : [])];
    const native = new URL(route.request().url()).pathname === '/api/v1/models';
    await route.fulfill({ json: native ? { models } : { data: models.map(m => ({ id: m.key })) } });
  });
  await page.goto('/');
  await page.getByText('LM Studio').first().click();
  const connect = page.getByRole('button', { name: 'Connect', exact: true });
  await connect.click();
  await expect(page.getByText(/Connected to LM Studio, but no language models are available/)).toBeVisible();
  includeChat = true;
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByText(/Connected! Found 1 model/)).toBeVisible();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('combobox').click();
  await expect(page.getByRole('option', { name: 'chat-model' })).toBeVisible();
  await expect(page.getByRole('option', { name: 'vectors' })).toHaveCount(0);
});
