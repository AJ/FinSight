import { expect, test } from '@playwright/test';
import { setupTestContext } from '../e2e/helpers/e2eHelpers';
import { cardRow, cardStatement, seedLedger } from '../e2e/helpers/uiFixtures';

test.beforeEach(async ({ context }) => setupTestContext(context));

test('real per-card utilization scrolls, updates its cue and removes the cue when rows fit', async ({ context, page }) => {
  await seedLedger(context, [cardRow()], Array.from({ length: 9 }, (_, i) => ({
    ...cardStatement, id: `card-${i}`, cardLastFour: String(1000 + i), totalDue: 1000,
  })));
  await page.goto('/');
  const region = page.getByRole('region', { name: 'Per Card', exact: true });
  await expect(region).toBeVisible();
  expect(await region.evaluate(e => e.scrollHeight > e.clientHeight)).toBe(true);
  await expect(page.getByText('More cards below', { exact: true })).toBeVisible();
  await expect(region).toHaveAttribute('tabindex', '0');
  await expect(region.getByRole('group')).toHaveCount(9);
  const heading = page.getByRole('heading', { name: 'Per Card' });
  await region.scrollIntoViewIfNeeded();
  const top = await heading.evaluate(el => el.getBoundingClientRect().top);
  await region.hover();
  await page.mouse.wheel(0, 150);
  await expect.poll(() => region.evaluate(e => e.scrollTop)).toBeGreaterThan(0);
  await expect(page.getByText('More cards above and below')).toBeVisible();
  expect(await heading.evaluate(el => el.getBoundingClientRect().top)).toBe(top);
  await region.evaluate(e => { e.scrollTop = e.scrollHeight; });
  await expect(page.getByText('More cards above', { exact: true })).toBeVisible();
  await expect(page.getByText('More cards below', { exact: true })).toHaveCount(0);
  await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('credit-card-storage')!);
    saved.state.statements = saved.state.statements.slice(0, 2);
    localStorage.setItem('credit-card-storage', JSON.stringify(saved));
  });
  await page.reload();
  await expect(page.getByRole('region', { name: 'Per Card', exact: true })).toBeVisible();
  await expect(page.getByText(/More cards (below|above)/)).toHaveCount(0);
  await expect(region).not.toHaveAttribute('tabindex', '0');
  expect(await region.evaluate(el => el.scrollHeight <= el.clientHeight)).toBe(true);
});

test('keeps the current bill until midnight and reports over-limit debt without overflowing the bar', async ({ context, page }) => {
  await page.clock.install({ time: new Date(2026, 3, 20, 23, 59) });
  await seedLedger(context, [cardRow()], [
    { ...cardStatement, statementDate: new Date(2026, 3, 20), totalDue: 9900 },
    { ...cardStatement, id: 'next', statementDate: new Date(2026, 3, 21), totalDue: 125000 },
    { ...cardStatement, id: 'other', cardLastFour: '5678', isPaid: true },
  ]);
  await page.goto('/');
  const row = page.getByRole('group', { name: 'Recorded utilization for HDFC ****1234' });
  const bar = row.getByRole('progressbar', { name: 'Credit utilization for HDFC ****1234' });
  await expect(row.getByText('9.9%', { exact: true })).toBeVisible();
  await expect(bar).toHaveAttribute('aria-valuetext', '9.9%');
  await page.clock.fastForward(120000);
  await expect(row.getByText('125%', { exact: true })).toBeVisible();
  await expect(bar).toHaveAttribute('aria-valuenow', '100');
  await expect(bar).toHaveAttribute('aria-valuetext', '125%');
  await expect(bar.locator('[data-slot="progress-indicator"]')).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
});
