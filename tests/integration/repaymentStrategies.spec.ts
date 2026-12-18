import { test, expect } from '@playwright/test';
import { setupTestContext } from '../e2e/helpers/e2eHelpers';
import { cardStatement, seedLedger } from '../e2e/helpers/uiFixtures';

test('changing priority by keyboard redistributes the monthly budget without modifying either bill', async ({ context, page }) => {
  await setupTestContext(context);
  await page.clock.setFixedTime(new Date('2025-12-15T06:30:00Z'));
  await seedLedger(context, [], [
    { ...cardStatement, id: 'high', cardIssuer: 'High', totalDue: 1000, minimumDue: 500, apr: 0.4 },
    { ...cardStatement, id: 'small', cardIssuer: 'Small', cardLastFour: '5678', totalDue: 500, minimumDue: 50, apr: 0.1 },
  ]);
  await page.goto('/credit-cards');
  const stored = () => page.evaluate(() => localStorage.getItem('credit-card-storage'));
  const before = await stored();
  expect(before).toBeTruthy();
  await page.getByRole('tab', { name: 'Repayment Strategy' }).click();
  const monthly = page.getByRole('textbox', { name: 'Monthly payment budget' });
  const results = page.getByRole('region', { name: 'Repayment results' });
  const breakdown = page.getByText(/Payment breakdown/);
  const selected = results.getByRole('region', { name: 'Your estimated result' });
  const allocation = (issuer: string) => page.getByRole('row').filter({ hasText: issuer }).getByRole('cell').last();
  const avalanche = page.getByRole('radio', { name: 'Avalanche' });
  const snowball = page.getByRole('radio', { name: 'Snowball' });
  const strategies = page.getByRole('radiogroup', { name: 'Payment strategy' });

  await monthly.fill('650');
  await breakdown.click();
  await expect(strategies).toHaveAccessibleDescription(/highest interest rate/);
  await expect(allocation('High')).toHaveText('₹600');
  await expect(allocation('Small')).toHaveText('₹50');
  await expect(selected).toContainText('₹57.85');
  // Radix schedules the focus change and selects the focused radio while
  // the arrow key is down. Wait for that focus event before releasing it.
  await avalanche.focus();
  await page.keyboard.down('ArrowRight');
  try {
    await expect(snowball).toBeFocused();
  } finally {
    await page.keyboard.up('ArrowRight');
  }
  await expect(snowball).toBeChecked();
  await expect(strategies).toHaveAccessibleDescription(/smallest remaining balance/);
  await expect(monthly).toHaveValue('650');
  await expect(allocation('High')).toHaveText('₹500');
  await expect(allocation('Small')).toHaveText('₹150');
  await expect(selected).toContainText('₹60.38');

  await monthly.fill('549');
  await expect(results).toContainText('shortfall of ₹1.');
  await expect(selected).toHaveCount(0);
  await expect(breakdown).toHaveCount(0);
  await monthly.fill('550');
  await expect(snowball).toBeChecked();
  await breakdown.click();
  await expect(allocation('High')).toHaveText('₹500');
  await expect(allocation('Small')).toHaveText('₹50');
  await monthly.clear();
  await expect(results).toContainText('Enter a monthly budget');
  await expect(breakdown).toHaveCount(0);
  expect(await stored()).toBe(before);
});
