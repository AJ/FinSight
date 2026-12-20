import { expect, test, type Page } from '@playwright/test';
import { setupTestContext } from './helpers/e2eHelpers';

test.beforeEach(async ({ context }) => {
  await setupTestContext(context);
});

async function startPlan(page: Page) {
  await page.goto('/budget?tab=plan&month=2026-11');
  await expect(page.getByRole('button', { name: 'Template', exact: true })).toBeVisible();
}

async function applyTemplate(page: Page) {
  await page.getByLabel('Total Budget', { exact: true }).fill('3000');
  await page.getByRole('button', { name: 'Template', exact: true }).click();
  await page.getByRole('menuitem', { name: /50\/30\/20/ }).click();
  await expect(page.getByRole('menu')).toHaveCount(0);
}

test('typed punctuation cannot turn a decimal or a negative amount into a larger budget', async ({ page }) => {
  await startPlan(page);
  const total = page.getByLabel('Total Budget', { exact: true });
  for (const text of ['12.50', '-25', '1e3', '9007199254740992']) {
    await total.fill('');
    await total.pressSequentially(text);
    await expect(total).toHaveValue(text);
    await expect(total).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByRole('button', { name: 'Template', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  }
  await page.getByRole('button', { name: 'Reset' }).click();
  await expect(total).toHaveValue('');
  await applyTemplate(page);
  const amount = page.getByLabel('Budget for Groceries');
  await amount.fill('');
  await amount.pressSequentially('12.50');
  await expect(amount).toHaveValue('12.50');
  await page.getByRole('button', { name: 'Track', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'No Budget Set' })).toBeVisible();
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  await expect(amount).toHaveValue('12.50');
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Template', exact: true })).toBeDisabled();
  await expect(page).toHaveURL(/tab=plan/);
  await amount.fill('12');
  const save = page.getByRole('button', { name: 'Save', exact: true });
  await expect(save).toBeEnabled();
  await save.click();
  await expect(page).toHaveURL(/tab=track/);
  await page.reload();
  await expect(page.getByText('Your planned total', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  await expect(amount).toHaveValue('12');
});

test('keyboard users can cancel removal, confirm it and add a category back', async ({ page }) => {
  await startPlan(page);
  await applyTemplate(page);
  const amount = page.getByLabel('Budget for Transportation');
  const remove = page.getByRole('button', { name: 'Remove Transportation', exact: true });
  await page.mouse.move(0, 0);
  await amount.focus();
  await page.keyboard.press('Tab');
  await expect(remove).toBeFocused();
  await expect(remove).toHaveCSS('opacity', '1');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(amount).toHaveValue('375');
  await remove.focus();
  await page.keyboard.press('Enter');
  await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
  await expect(amount).toHaveCount(0);
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Transportation' }).click();
  await expect(amount).toHaveValue('');
  await remove.focus();
  await page.keyboard.press('Enter');
  await expect(amount).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('inserting a complete decimal string cannot produce a whole amount', async ({ page }) => {
  await startPlan(page);
  const total = page.getByLabel('Total Budget', { exact: true });
  await total.fill('100');
  await total.selectText();
  // Insert the complete clipboard string without modifying the system clipboard.
  await page.keyboard.insertText('12.50');
  await expect(total).toHaveValue('12.50');
  await expect(total).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByRole('button', { name: 'Template', exact: true })).toBeDisabled();
});

test.describe('touch layout', () => {
  test.use({ hasTouch: true });
  test('keeps category controls and totals inside the available width', async ({ page }) => {
    await startPlan(page);
    await applyTemplate(page);
    for (const width of [390, 480, 768, 1280]) {
      await page.setViewportSize({ width, height: 850 });
      const remove = page.getByRole('button', { name: 'Remove Transportation', exact: true });
      await expect(remove).toHaveCSS('opacity', '1');
      const controls = page.locator('[data-slot="budget-category-controls"]');
      expect(await controls.count()).toBe(8);
      for (const row of await controls.all()) {
        expect(await row.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      }
      const summary = page.getByText('100% of budget').locator('..');
      expect(await summary.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      expect((await remove.boundingBox())!.x).toBeLessThan(width);
    }
  });
});

for (const [code, total] of [['USD', 100], ['USD', 1], ['JPY', 100], ['KWD', 1]] as const) {
  test(`Auto-fill saves every whole unit of ${total} ${code} across reload`, async ({ page, context }) => {
    const currency = {
      USD: { code, symbol: '$', name: 'US Dollar' },
      JPY: { code, symbol: '¥', name: 'Japanese Yen' },
      KWD: { code, symbol: 'KD', name: 'Kuwaiti Dinar' },
    }[code];
    await context.addInitScript(currency => {
      localStorage.setItem('settings-storage', JSON.stringify({ version: 6, state: { currency } }));
      const transactions = ['shopping', 'groceries', 'dining'].flatMap(category =>
        ['08', '09', '10'].map(month => ({
          id: category + month, description: category, date: `2026-${month}-10T12:00:00Z`,
          amount: 10, category, type: 'debit', transactionSubType: 'purchase',
          sourceType: 'bank', localCurrency: currency, isInternational: false,
        })));
      localStorage.setItem('transaction-storage', JSON.stringify({ version: 4, state: { transactions } }));
    }, currency);
    await startPlan(page);
    const budget = page.getByLabel('Total Budget', { exact: true });
    await budget.fill(String(total));
    const fill = page.getByRole('button', { name: 'Auto-fill', exact: true });
    await expect(fill).toBeEnabled();
    await fill.click();
    const inputs = page.getByLabel(/^Budget for /);
    await expect(inputs).toHaveCount(3);
    const values = () => inputs.evaluateAll(fields => fields.map(field => Number((field as HTMLInputElement).value)));
    const amounts = await values();
    expect([...amounts].sort((a, b) => a - b)).toEqual(total === 1 ? [0, 0, 1] : [33, 33, 34]);
    await expect(page.getByText('100% of budget')).toBeVisible();
    const save = page.getByRole('button', { name: 'Save', exact: true });
    await inputs.first().fill('0.001');
    await expect(inputs.first()).toHaveValue('0.001');
    await expect(save).toBeDisabled();
    await expect(fill).toBeDisabled();
    await inputs.first().fill(String(amounts[0] + 1));
    await expect(save).toBeDisabled();
    await inputs.first().fill(String(amounts[0]));
    await save.click();
    await expect(page).toHaveURL(/tab=track/);
    await page.reload();
    await expect(page.getByText('Your planned total', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Plan', exact: true }).click();
    await expect(budget).toHaveValue(String(total));
    await expect(inputs).toHaveCount(3);
    expect(await values()).toEqual(amounts);
  });
}

test('a historical plan only uses activity before its selected month', async ({ page, context }) => {
  await context.addInitScript(() => {
    const transactions = ['groceries', 'dining'].map((category, index) => ({
      id: category, description: category, date: index ? '2025-10-15T12:00:00Z' : '2025-09-15T12:00:00Z',
      amount: index ? 99999 : 100, category, type: 'debit', transactionSubType: 'purchase',
      sourceType: 'bank', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, isInternational: false,
    }));
    localStorage.setItem('transaction-storage', JSON.stringify({ version: 4, state: { transactions } }));
  });
  await page.goto('/budget?tab=plan&month=2025-10');
  await page.getByLabel('Total Budget', { exact: true }).fill('1000');
  const fill = page.getByRole('button', { name: 'Auto-fill', exact: true });
  await expect(fill).toHaveAccessibleDescription(/1 budget activity record from Sep 2025/);
  await fill.click();
  await expect(page.getByLabel('Budget for Groceries')).toHaveValue('1000');
  await expect(page.getByLabel('Budget for Dining')).toHaveCount(0);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page).toHaveURL(/tab=track/);
  await page.reload();
  await expect(page.getByText('Your planned total', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  await expect(page.getByLabel('Budget for Groceries')).toHaveValue('1000');
  await expect(page.getByLabel('Budget for Dining')).toHaveCount(0);
});
