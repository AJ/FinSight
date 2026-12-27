import { test, expect } from '@playwright/test';
import { clearAllStorage } from '@tests/utils/storageHelpers';

/**
 * E2E tests for the 3-step onboarding wizard.
 *
 * This suite does NOT use `setupTestContext` — it needs fresh browser state
 * to trigger the onboarding overlay. Each test starts with empty storage.
 *
 * Wizard flow:
 *   Step 1: Select provider (Ollama / LM Studio) → connect to server
 *   Step 2: Select model from discovered models
 *   Step 3: Select currency → "Get Started" completes onboarding
 */

test.describe('Onboarding wizard', () => {
  test.beforeEach(async ({ context }) => {
    await clearAllStorage(context);
  });

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /**
   * Mock LM Studio endpoints (OpenAI-compatible). These are simpler to mock
   * because they use standard `/v1/models` paths.
   */
  async function mockLmStudioEndpoints(
    context: import('@playwright/test').BrowserContext,
    options?: { modelsStatus?: number },
  ) {
    const modelsStatus = options?.modelsStatus ?? 200;

    await context.route('**/v1/models', async (route) => {
      if (modelsStatus !== 200) {
        await route.fulfill({
          status: modelsStatus,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Server error' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: [{ id: 'test-model-1' }, { id: 'test-model-2' }],
        }),
      });
    });

    // Mock chat completions for any background calls
    await context.route('**/v1/chat/completions', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          choices: [{ message: { content: '[]' } }],
        }),
      });
    });
  }

  /**
   * Completes Step 1: selects LM Studio provider and connects.
   */
  async function completeStep1(page: import('@playwright/test').Page) {
    // Step 1: Select LM Studio provider
    await expect(page.getByRole('heading', { name: 'Welcome to FinSight' })).toBeVisible({ timeout: 10000 });

    // Click the LM Studio card
    await page.getByText('LM Studio').first().click();

    // The URL input should be populated with the default LM Studio URL
    const urlInput = page.locator('#serverUrl');
    await expect(urlInput).toBeVisible();
    await expect(urlInput).toHaveValue('http://localhost:1234');

    // Click Connect
    const connectBtn = page.getByRole('button', { name: 'Connect' });
    await expect(connectBtn).toBeVisible();
    await connectBtn.click();

    // Wait for connection success indicator
    await expect(page.getByText(/connected.*found.*model/i)).toBeVisible({ timeout: 10000 });

    // Click Continue to advance to Step 2
    await page.getByRole('button', { name: 'Continue' }).click();
  }

  /**
   * Completes Step 2: selects the first model from the dropdown.
   */
  async function completeStep2(page: import('@playwright/test').Page) {
    await expect(page.getByRole('heading', { name: 'Connect to AI Provider' })).toBeVisible({ timeout: 5000 });

    // react-select uses a text input that we type into to filter, then select
    const modelInput = page.locator('#model');
    await expect(modelInput).toBeVisible();
    await modelInput.click();

    // Select the first model option
    await page.getByText('test-model-1').first().click();

    // Click Continue
    await page.getByRole('button', { name: 'Continue' }).click();
  }

  /**
   * Completes Step 3: selects USD as currency and finishes onboarding.
   */
  async function completeStep3(page: import('@playwright/test').Page) {
    await expect(page.getByRole('heading', { name: 'Select Your Currency' })).toBeVisible({ timeout: 5000 });

    // Type into the react-select currency input
    const currencyInput = page.locator('#currency');
    await expect(currencyInput).toBeVisible();
    await currencyInput.click();
    await currencyInput.fill('USD');

    // Select USD from the dropdown
    await page.getByText('USD - US Dollar').click();

    // Click "Get Started" to complete
    await page.getByRole('button', { name: 'Get Started' }).click();
  }

  // ---------------------------------------------------------------------------
  // Tests
  // ---------------------------------------------------------------------------

  test('completes 3-step onboarding and verifies settings are saved', async ({ page, context }) => {
    await mockLmStudioEndpoints(context);

    await page.goto('/');

    await completeStep1(page);
    await completeStep2(page);
    await completeStep3(page);

    // Onboarding dialog should be gone — check that the dialog description (unique to the modal) disappears
    await expect(page.getByText("Let's set up your AI provider to get started")).not.toBeVisible({ timeout: 5000 });

    // Verify settings were persisted to localStorage
    const settings = await page.evaluate(() => {
      const raw = localStorage.getItem('settings-storage');
      return raw ? JSON.parse(raw) : null;
    });

    expect(settings).not.toBeNull();
    expect(settings.state.llmProvider).toBe('lmstudio');
    expect(settings.state.llmModel).toBe('test-model-1');
    expect(settings.state.currency.code).toBe('USD');

    // Verify onboarding is marked complete
    const onboarding = await page.evaluate(() => {
      const raw = localStorage.getItem('onboarding-storage');
      return raw ? JSON.parse(raw) : null;
    });
    expect(onboarding.state.hasCompletedOnboarding).toBe(true);
  });

  test('keeps setup open when the verified server cannot be saved and allows retry', async ({ page, context }) => {
    await mockLmStudioEndpoints(context);
    let generations = 0;
    page.on('request', request => { if (request.url().endsWith('/chat/completions')) generations++; });
    await page.goto('/');
    await completeStep1(page);
    await completeStep2(page);
    await page.evaluate(() => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === 'settings-storage') {
          Storage.prototype.setItem = write;
          throw new DOMException('Storage full', 'QuotaExceededError');
        }
        write.call(this, key, value);
      };
    });
    await completeStep3(page);
    await expect(page.getByRole('alert').filter({ hasText: /couldn’t save/ })).toBeVisible();
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('onboarding-storage')!).state.hasCompletedOnboarding)).toBe(false);
    await page.getByRole('button', { name: 'Get Started' }).click();
    await expect(page.getByRole('heading', { name: 'Select Your Currency' })).toHaveCount(0);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('settings-storage')!).state))
      .toMatchObject({ llmModel: 'test-model-1', llmServerUrl: 'http://localhost:1234', currency: { code: 'USD' } });
    expect(generations).toBe(0);
  });

  test('connection failure shows error message', async ({ page, context }) => {
    // Mock a server error on the models endpoint
    await mockLmStudioEndpoints(context, { modelsStatus: 500 });

    await page.goto('/');

    await expect(page.getByRole('heading', { name: 'Welcome to FinSight' })).toBeVisible({ timeout: 10000 });

    // Select LM Studio
    await page.getByText('LM Studio').first().click();

    // Click Connect
    const connectBtn = page.getByRole('button', { name: 'Connect' });
    await connectBtn.click();

    // Should see an error message about connection failure
    await expect(page.getByText(/cannot reach|connection failed|error/i)).toBeVisible({ timeout: 10000 });

    // Continue button should remain disabled (not connected)
    const continueBtn = page.getByRole('button', { name: 'Continue' });
    await expect(continueBtn).toBeDisabled();
  });

  // G-03: hold only the original HTTP reply so the wizard and both adapters
  // exercise their normal connection logic in a reproducible order.
  for (const change of ['provider', 'URL']) {
    for (const scenario of ['success before reconnect', 'success after reconnect', 'failure after reconnect']) {
      test(`G-03 ignores old ${scenario} after changing ${change}`, async ({ page }) => {
        const original = 'http://localhost:11435/api/tags';
        const replacement = change === 'provider' ? 'http://localhost:1234' : 'http://localhost:11436';
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        await page.route(original, async route => {
          await held;
          await route.fulfill(scenario === 'failure after reconnect'
            ? { status: 503, json: { error: 'Server unavailable' } }
            : { json: { models: [{ name: 'obsolete-model' }] } });
        });
        await page.route(replacement + '/api/tags', route =>
          route.fulfill({ json: { models: [{ name: 'current-model' }] } }));
        await page.route(replacement + '/v1/models', route =>
          route.fulfill({ json: { data: [{ id: 'current-model' }] } }));
        await page.route(replacement + '/api/v1/models', route => route.fulfill({ status: 404 }));

        await page.goto('/');
        const url = page.getByLabel('Server URL');
        const connect = page.getByRole('button', { name: 'Connect', exact: true });
        const next = page.getByRole('button', { name: 'Continue', exact: true });
        await page.getByText('Ollama', { exact: true }).first().click();
        await url.fill('http://localhost:11435');
        const pending = page.waitForRequest(original);
        await connect.click();
        await pending;
        if (change === 'provider') await page.getByText('LM Studio', { exact: true }).first().click();
        else await url.fill(replacement);
        await expect(url).toHaveValue(replacement);
        await expect(next).toBeDisabled();

        const beforeReconnect = scenario === 'success before reconnect';
        if (!beforeReconnect) {
          await connect.click();
          await expect(next).toBeEnabled();
        }
        const reply = page.waitForResponse(original);
        release();
        const response = await reply;
        expect(response.status()).toBe(scenario === 'failure after reconnect' ? 503 : 200);
        await response.finished();
        // Let the wizard render any state change triggered by the late response.
        await page.evaluate(() => new Promise<void>(resolve =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        if (beforeReconnect) {
          await expect(next).toBeDisabled();
          await expect(page.getByText(/Connected! Found/)).toHaveCount(0);
          await connect.click();
        }
        await expect(next).toBeEnabled();
        await expect(url).toHaveValue(replacement);
        await next.click();
        await page.locator('#model').click();
        await expect(page.getByText('current-model', { exact: true }).first()).toBeVisible();
        await expect(page.getByText('obsolete-model', { exact: true })).toHaveCount(0);
      });
    }
  }

  test('model list populates after successful connection', async ({ page, context }) => {
    await mockLmStudioEndpoints(context);

    await page.goto('/');

    await completeStep1(page);

    // Now on Step 2 — verify the model dropdown has options
    await expect(page.getByRole('heading', { name: 'Connect to AI Provider' })).toBeVisible({ timeout: 5000 });

    const modelInput = page.locator('#model');
    await modelInput.click();

    // Both test models should appear in the dropdown
    await expect(page.getByText('test-model-1')).toBeVisible({ timeout: 5000 });
    await expect(page.getByText('test-model-2')).toBeVisible({ timeout: 5000 });
  });

  test('currency selection persists in localStorage', async ({ page, context }) => {
    await mockLmStudioEndpoints(context);

    await page.goto('/');

    await completeStep1(page);
    await completeStep2(page);

    // Step 3: select EUR this time
    await expect(page.getByRole('heading', { name: 'Select Your Currency' })).toBeVisible({ timeout: 5000 });

    const currencyInput = page.locator('#currency');
    await currencyInput.click();
    await currencyInput.fill('EUR');

    await page.getByText('EUR - Euro').click();

    await page.getByRole('button', { name: 'Get Started' }).click();

    // Verify EUR is persisted
    await expect(page.getByRole('heading', { name: 'Select Your Currency' })).toHaveCount(0);

    const settings = await page.evaluate(() => {
      const raw = localStorage.getItem('settings-storage');
      return raw ? JSON.parse(raw) : null;
    });

    expect(settings.state.currency.code).toBe('EUR');
    expect(settings.state.currency.symbol).toBe('€');
    expect(settings.state.currency.name).toBe('Euro');
  });

  test('onboarding blocks access to other pages until complete', async ({ page, context }) => {
    await mockLmStudioEndpoints(context);

    await page.goto('/');

    // Onboarding dialog should be showing
    await expect(page.getByRole('heading', { name: 'Welcome to FinSight' })).toBeVisible({ timeout: 10000 });

    // Try navigating to /transactions
    await page.goto('/transactions');

    // The onboarding dialog should still be visible — it's a modal overlay
    // that prevents interaction with the rest of the page
    await expect(page.getByRole('heading', { name: 'Welcome to FinSight' })).toBeVisible({ timeout: 10000 });

    // The dialog prevents closing (no close button, no Escape)
    // Verify the dialog is still open by checking the step indicator is visible
    await expect(page.getByText("Let's set up your AI provider to get started")).toBeVisible({ timeout: 5000 });
  });
});
