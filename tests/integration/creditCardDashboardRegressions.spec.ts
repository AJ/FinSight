import { expect, test } from '@playwright/test';
import { setupTestContext } from '../e2e/helpers/e2eHelpers';
import { cardRow, cardStatement, seedLedger } from '../e2e/helpers/uiFixtures';

test.beforeEach(async ({ context }) => setupTestContext(context));

test('real merchant chart responds to hover and Show all while retaining table totals', async ({ context, page }) => {
  const rows = Array.from({ length: 12 }, (_, i) => cardRow({ id: `merchant-${i}`, amount: (i + 1) * 100,
    merchant: `Merchant ${i} ${'Long name '.repeat(10)}`, description: `Merchant purchase ${i}` }));
  await seedLedger(context, rows, [cardStatement]);
  await page.goto('/credit-cards');
  await page.getByRole('tab', { name: 'Spending', exact: true }).click();
  const widget = page.locator('[data-slot="card"]').filter({ has: page.getByText('Spending Breakdown', { exact: true }) });
  const selector = await widget.getByRole('combobox', { name: 'Group by' }).boundingBox();
  const visualization = await widget.getByRole('group', { name: 'Visualization' }).boundingBox();
  if (!selector || !visualization) throw new Error('Missing real visualization controls');
  expect(Math.abs(selector.height - visualization.height)).toBeLessThanOrEqual(1);
  await widget.getByRole('combobox', { name: 'Group by' }).click();
  await page.getByRole('option', { name: 'Merchant', exact: true }).click();
  const canvas = widget.locator('canvas');
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Missing real chart layout');
  expect(box.width).toBeGreaterThan(500);
  await page.mouse.move(0, 0);
  // Read the text drawn by the real Chart.js tooltip in addition to checking pixels.
  await canvas.evaluate(element => {
    const ctx = (element as HTMLCanvasElement).getContext('2d')!;
    const draw = ctx.fillText.bind(ctx);
    ctx.fillText = (...args) => {
      if (args[0].includes('Merchant') && !args[0].includes('…')) element.setAttribute('data-full-label', args[0]);
      draw(...args);
    };
  });
  const initial = await canvas.screenshot();
  await canvas.hover({ position: { x: box.width * 0.65, y: box.height * 0.1 } });
  await expect.poll(async () => (await canvas.screenshot()).equals(initial)).toBe(false);
  await expect(canvas).toHaveAttribute('data-full-label', /Merchant 11 (Long name ){9}Long name/);
  await widget.getByRole('button', { name: 'Show all merchants', exact: true }).click();
  await expect(widget.getByRole('button', { name: 'Show top 10', exact: true })).toBeVisible();
  await widget.getByRole('button', { name: 'Table', exact: true }).click();
  await expect(widget.getByRole('rowheader')).toHaveCount(12);
  await expect(widget.getByLabel('Analysis reconciliation')).toContainText('Net card spending₹7,800');
  await page.setViewportSize({ width: 390, height: 844 });
  const diagnostic = await widget.evaluate(e => {
    const edge = e.getBoundingClientRect().right;
    return [...e.querySelectorAll<HTMLElement>('*')].filter(child => child.getBoundingClientRect().right > edge + 1)
      .slice(0, 12).map(child => ({ tag: child.tagName, classes: child.className, width: child.clientWidth, scrollWidth: child.scrollWidth }));
  });
  expect(await widget.evaluate(e => e.scrollWidth <= e.clientWidth), JSON.stringify(diagnostic)).toBe(true);
});
