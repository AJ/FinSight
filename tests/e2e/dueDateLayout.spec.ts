import { test, expect } from '@playwright/test';
import { setupTestContext } from './helpers/e2eHelpers';
import { cardRow, cardStatement, seedLedger } from './helpers/uiFixtures';

test('the dashboard grid leaves enough space for balances and due dates beside the open sidebar', async ({ context, page }, testInfo) => {
  await setupTestContext(context);
  await page.clock.setFixedTime(new Date('2026-10-28T06:30:00Z'));
  await seedLedger(context, [cardRow()], [{
    ...cardStatement, cardIssuer: 'Airtel Axis Bank', cardLastFour: '0503',
    totalDue: 11217.94, minimumDue: 225, paymentDueDate: new Date('2024-12-11'),
  }, {
    ...cardStatement, id: 'hdfc', cardIssuer: 'HDFC Bank', cardLastFour: '9633',
    totalDue: 29829, minimumDue: 1520, paymentDueDate: new Date('2026-03-22'),
  }]);
  await page.setViewportSize({ width: 880, height: 800 });
  await page.goto('/');
  await page.evaluate(() => {
    const ledger = JSON.parse(localStorage.getItem('transaction-storage') ?? 'null');
    ledger.state.bankSummaries = [{
      id: 'test-bank', bankName: 'Example Bank', accountNumber: '1234',
      statementDate: '2026-10-27', closingBalanceDate: '2026-10-27', closingBalance: 791.27,
    }];
    localStorage.setItem('transaction-storage', JSON.stringify(ledger));
  });
  await page.reload();

  const sidebar = page.getByRole('complementary');
  await expect(sidebar.getByRole('button', { name: 'Dashboard', exact: true })).toBeVisible();
  const balances = page.getByRole('region', { name: 'Balances & Credit' });
  const grid = balances.locator(':scope > .grid');
  const widgets = grid.locator(':scope > [data-slot="card"]');
  await expect(widgets).toHaveCount(3);
  await expect(balances.getByRole('status', { name: 'Estimated net position amount' })).toContainText('₹40,255.67');
  const dueDates = widgets.filter({ hasText: 'Payment Due Dates' });
  const paymentActions = dueDates.getByRole('button', { name: 'Paid', exact: true });
  await expect(paymentActions).toHaveCount(2);

  for (const { width, columns } of [{ width: 880, columns: 1 }, { width: 1040, columns: 2 }, { width: 1440, columns: 3 }]) {
    await page.setViewportSize({ width, height: 800 });
    await expect.poll(() => grid.evaluate(element =>
      getComputedStyle(element).gridTemplateColumns.split(/\s+/).length)).toBe(columns);
    const widgetWidths = await widgets.evaluateAll(elements => elements.map(element => ({
      width: element.getBoundingClientRect().width,
      fits: element.scrollWidth <= element.clientWidth + 1,
    })));
    expect(widgetWidths.every(widget => widget.width >= 319 && widget.fits)).toBe(true);
    const panelBounds = await dueDates.boundingBox();
    if (!panelBounds) throw new Error('Expected the Payment Due Dates widget to render');
    for (const button of await paymentActions.all()) {
      const bounds = await button.boundingBox();
      if (!bounds) throw new Error('Expected the Paid button to render');
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(panelBounds.x + panelBounds.width);
    }
    if (width === 880) await balances.screenshot({ path: testInfo.outputPath('balances-with-open-sidebar.png') });
  }
});

for (const width of [520, 320]) {
  test(`due-date rows keep identity, amount and actions separate in a ${width}px column`, async ({ context, page }, testInfo) => {
    await setupTestContext(context);
    await page.clock.setFixedTime(new Date('2026-10-28T06:30:00Z'));
    await seedLedger(context, [cardRow()], [
      { ...cardStatement, id: 'axis', cardIssuer: 'Airtel Axis Bank', cardLastFour: '0503',
        totalDue: 11217.94, minimumDue: 225, paymentDueDate: new Date('2024-12-11') },
      { ...cardStatement, id: 'hdfc', cardIssuer: 'HDFC Bank', cardLastFour: '9633',
        totalDue: 178458, minimumDue: 8930, paymentDueDate: new Date('2026-02-22') },
      { ...cardStatement, id: 'unknown', cardIssuer: 'Bank With A Longer Printed Name', cardLastFour: '2468',
        totalDue: null, minimumDue: null, paymentDueDate: null },
      { ...cardStatement, id: 'future', cardIssuer: 'Upcoming Bank', cardLastFour: '1357',
        paymentDueDate: new Date('2026-10-29') },
    ]);
    await page.goto('/');
    const panel = page.locator('[data-slot="card"]').filter({
      has: page.locator('[data-slot="card-title"]').getByText('Payment Due Dates', { exact: true }),
    });
    await expect(panel).toBeVisible();
    // Exercise the constrained dashboard column independently of the outer grid.
    await panel.evaluate((element, columnWidth) => { element.style.width = `${columnWidth}px`; }, width);
    await panel.scrollIntoViewIfNeeded();
    await expect(panel.getByText('Due date passed', { exact: true })).toHaveCount(2);
    await expect(panel.getByText(/A due date has passed\. Check/)).toHaveCount(0);
    await expect(panel.getByText('Due date not available', { exact: true })).toHaveCount(1);
    await expect(panel.getByText('Tomorrow', { exact: true })).toBeVisible();

    for (const identity of ['Airtel Axis Bank ****0503', 'HDFC Bank ****9633',
      'Bank With A Longer Printed Name ****2468', 'Upcoming Bank ****1357']) {
      const name = panel.getByText(identity, { exact: true });
      await expect(name).toBeVisible();
      const row = name.locator('..');
      const amount = row.locator('.font-mono');
      const minimum = row.getByText(/^Min:/);
      const dueDate = row.getByText(/^(Due:|Due date not available)/);
      const paid = row.getByRole('button', { name: 'Paid', exact: true });
      const nameBounds = await name.boundingBox();
      const amountBounds = await amount.boundingBox();
      const minimumBounds = await minimum.boundingBox();
      const dateBounds = await dueDate.boundingBox();
      const paidBounds = await paid.boundingBox();
      if (!nameBounds || !amountBounds || !minimumBounds || !dateBounds || !paidBounds) {
        throw new Error('Expected rendered identity, amount, minimum, date and Paid action');
      }
      const rightEdge = ({ x, width }: { x: number; width: number }) => x + width;
      expect(rightEdge(nameBounds)).toBeLessThanOrEqual(amountBounds.x);
      expect(Math.abs(nameBounds.y - amountBounds.y)).toBeLessThanOrEqual(1);
      expect(Math.abs(nameBounds.x - dateBounds.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(rightEdge(amountBounds) - rightEdge(minimumBounds))).toBeLessThanOrEqual(1);
      expect(dateBounds.y - (nameBounds.y + nameBounds.height)).toBeLessThanOrEqual(5);
      if (width === 520) {
        expect(Math.abs(paidBounds.y - amountBounds.y)).toBeLessThanOrEqual(1);
        expect(rightEdge(amountBounds)).toBeLessThanOrEqual(paidBounds.x);
      } else {
        expect(Math.abs(minimumBounds.y - dateBounds.y)).toBeLessThanOrEqual(1);
        expect(Math.abs(rightEdge(amountBounds) - rightEdge(paidBounds))).toBeLessThanOrEqual(1);
        const warning = row.getByRole('button', { name: 'Due date passed — payment not confirmed', exact: true });
        if (await warning.count()) {
          const warningBounds = await warning.boundingBox();
          if (!warningBounds) throw new Error('Expected rendered overdue warning');
          expect(Math.abs(nameBounds.x - warningBounds.x)).toBeLessThanOrEqual(1);
          expect(Math.abs((warningBounds.y + warningBounds.height / 2) - (paidBounds.y + paidBounds.height / 2))).toBeLessThanOrEqual(1);
        }
      }
      expect(await row.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      await expect(paid).toBeVisible();
    }
    const pastDate = panel.getByRole('button', { name: 'Due date passed — payment not confirmed', exact: true }).first();
    await pastDate.hover();
    await expect(page.getByRole('tooltip')).toContainText('Payment not confirmed.');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('tooltip')).toHaveCount(0);
    await panel.screenshot({ path: testInfo.outputPath(`due-dates-${width}.png`) });

    await panel.getByText('Airtel Axis Bank ****0503', { exact: true }).locator('..')
      .getByRole('button', { name: 'Paid', exact: true }).click();
    await expect(panel.getByText('Airtel Axis Bank ****0503', { exact: true })).toHaveCount(0);
    await expect(panel.getByText('HDFC Bank ****9633', { exact: true })).toBeVisible();
    await page.reload();
    await expect(panel.getByText('Airtel Axis Bank ****0503', { exact: true })).toHaveCount(0);
    await expect(panel.getByText('HDFC Bank ****9633', { exact: true })).toBeVisible();
  });
}
