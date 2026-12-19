import { expect, test } from '@playwright/test';
import { setupTestContext } from './helpers/e2eHelpers';
import { cardRow, cardStatement, seedLedger } from './helpers/uiFixtures';

for (const width of [1440, 440]) {
  test(`reported rewards retain combined changes and arbitrary expiry entries at ${width}px`, async ({ context, page }, testInfo) => {
    await setupTestContext(context);
    await page.setViewportSize({ width, height: 1000 });
    await page.clock.setFixedTime(new Date('2026-10-28T06:30:00Z'));
    const points = { openingBalance: 1000, earned: 200, redeemed: 0, expired: null, closingBalance: 1150 };
    await seedLedger(context, [cardRow()], [
      { ...cardStatement, id: 'combined', cardIssuer: 'Example Bank', cardLastFour: '0001',
        rewardPoints: { ...points, changes: [{ label: 'Adjusted/Lapsed', points: 50 },
          { label: 'Disbursed', points: 0 }],
        expiry: [{ label: 'IN 30 DAYS', points: 100, date: null, days: 30, basis: 'in' },
          { label: 'WITHIN 60 DAYS', points: 200, date: null, days: 60, basis: 'within' },
          { label: 'At the next membership renewal', points: null, date: null, days: null, basis: 'unspecified' }] } },
      { ...cardStatement, id: 'expired', cardIssuer: 'Different Bank', cardLastFour: '0002',
        statementDate: new Date('2026-10-01'), rewardPoints: { ...points, changes: [
          { label: 'Forfeited units', points: 15 },
          { label: 'Manual correction', points: -5 }],
        expiry: [{ label: 'Expires November 15', points: 25, date: '2026-11-15', days: null, basis: 'unspecified' }] } },
      { ...cardStatement, id: 'old', cardIssuer: 'Legacy Bank', cardLastFour: '0003', rewardPoints: points },
    ]);
    await page.goto('/credit-cards');
    await page.getByRole('tab', { name: 'Rewards', exact: true }).click();
    const panel = page.locator('[data-slot="card"]').filter({
      has: page.locator('[data-slot="card-title"]').filter({ hasText: /^Reward Points/ }),
    });
    await expect(panel).toBeVisible();
    const combined = panel.getByText('Example Bank ****0001', { exact: true }).locator('../..');
    await expect(combined.getByRole('region', { name: 'Other points changes' })).toContainText('Adjusted/Lapsed');
    await expect(combined.getByText('Disbursed', { exact: true })).toBeVisible();
    await expect(combined.getByText('0 pts', { exact: true })).toBeVisible();
    const expiry = combined.getByRole('region', { name: 'Reported points expiry' });
    await expect(expiry.getByText('In 30 days', { exact: true })).toBeVisible();
    await expect(expiry.getByText('Within 60 days', { exact: true })).toBeVisible();
    await expect(expiry.getByText('At the next membership renewal', { exact: true })).toBeVisible();
    await expect(expiry.getByText('Not reported', { exact: true })).toBeVisible();
    await expect(combined.getByText(/Expired points unavailable/)).toHaveCount(0);
    const different = panel.getByText('Different Bank ****0002', { exact: true }).locator('../..');
    await expect(different.getByText('Forfeited units', { exact: true })).toBeVisible();
    await expect(different.getByText('Manual correction', { exact: true })).toBeVisible();
    await expect(different.getByText('-5 pts', { exact: true })).toBeVisible();
    await expect(different.getByText('On 15 Nov 2026', { exact: true })).toBeVisible();
    const legacy = panel.getByText('Legacy Bank ****0003', { exact: true }).locator('../..');
    await expect(legacy.getByText('Expiry information not reported.', { exact: true })).toBeVisible();
    await expect(legacy.getByRole('region', { name: 'Reported points expiry' })).toHaveCount(0);
    await expect(panel.getByText('1 expiring', { exact: true })).toBeVisible();
    expect(await panel.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await panel.screenshot({ path: testInfo.outputPath(`reported-rewards-${width}.png`) });
    await page.reload();
    await page.getByRole('tab', { name: 'Rewards', exact: true }).click();
    await expect(combined.getByText('Adjusted/Lapsed', { exact: true })).toBeVisible();
    await expect(expiry.getByText('Within 60 days', { exact: true })).toBeVisible();
    await expect(panel.getByText('1 expiring', { exact: true })).toBeVisible();
  });

  test(`Rewards distinguishes conflicting statements and expands dated alerts at ${width}px`, async ({ context, page }) => {
    await setupTestContext(context);
    await page.setViewportSize({ width, height: 900 });
    await page.clock.setFixedTime(new Date('2026-10-28T06:30:00Z'));
    const points = { openingBalance: 1000, earned: 34, redeemed: 0, expired: null, closingBalance: 1034 };
    const current = { ...cardStatement, statementDate: new Date('2026-10-01'), cashbackEarned: 125 };
    const other = { ...current, cardLastFour: '4321', cashbackEarned: 0 };
    await seedLedger(context, [cardRow()], [
      { ...cardStatement, id: 'old', cashbackEarned: 0, rewardPoints: { ...points, expired: 35 } },
      { ...current, rewardPoints: { ...points, changes: [], expiry: [
        ...[4, 2, 1, 3].map(day => ({ label: 'Expires', points: day * 10, date: `2026-11-0${day}`,
          days: null, basis: 'unspecified' as const })),
        { label: 'Valid until', date: '10/11/2026', points: 155, days: null, basis: 'unspecified' },
      ] } },
      { ...current, id: 'future', statementDate: new Date('2026-11-15'), cashbackEarned: 999,
        rewardPoints: { ...points, closingBalance: 890 } },
      { ...other, id: 'first', rewardPoints: points },
      { ...other, id: 'second', rewardPoints: { ...points, closingBalance: 780 } },
    ]);
    await page.goto('/credit-cards');
    await page.getByRole('tab', { name: 'Rewards', exact: true }).click();
    const panel = page.getByRole('tabpanel');
    await expect(panel.getByText('Excluded 1 future-dated statement.')).toHaveCount(2);
    await expect(panel.getByText('1,034 pts', { exact: true })).toBeVisible();
    await expect(panel).not.toContainText('890 pts');
    const cashback = panel.getByText('Total Cashback', { exact: true }).locator('..');
    await expect(cashback).toContainText('₹125');
    await expect(panel).toContainText('-35 expired');
    await expect(panel).toContainText('expired in 1/2');
    await expect(panel).toContainText('Valid until 10/11/2026');
    const rewardCard = panel.locator('[data-slot="card"]').filter({ hasText: 'Points Expiring Soon' });
    const conflict = rewardCard.getByText('HDFC ****4321', { exact: true }).locator('../..');
    await expect(conflict).toContainText('latest statements disagree');
    await expect(conflict).toContainText('Points balance unavailable');
    await expect(rewardCard.getByText('1,034', { exact: true })).toBeVisible();
    await expect(panel).toContainText('4 expiring');
    const alerts = panel.getByRole('region', { name: 'Points Expiring Soon' });
    const amounts = alerts.getByText(/^\d+ pts$/);
    await expect(amounts).toHaveText(['10 pts', '20 pts', '30 pts']);
    await alerts.getByRole('button', { name: 'Show 1 more', expanded: false }).click();
    await expect(amounts).toHaveText(['10 pts', '20 pts', '30 pts', '40 pts']);
    expect(await alerts.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await alerts.getByRole('button', { name: 'Show less', expanded: true }).click();
    await expect(amounts).toHaveCount(3);
    await page.reload();
    await page.getByRole('tab', { name: 'Rewards', exact: true }).click();
    await expect(panel).toContainText('4 expiring');
    await expect(panel).toContainText('Valid until 10/11/2026');
  });
}
