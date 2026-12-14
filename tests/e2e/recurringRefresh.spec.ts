import { test, expect } from '@playwright/test';
import { setupTestContext } from './helpers/e2eHelpers';
import { bankRow, seedLedger } from './helpers/uiFixtures';
import { getTransactionsFromStorage } from '@tests/utils/storageHelpers';

test.describe('Recurring payment refresh', () => {
  test.use({ timezoneId: 'Asia/Kolkata' });
  test('shows separate Auto payments and no preferred treatment for a familiar brand', async ({ page, context }) => {
    await setupTestContext(context);
    await page.clock.setFixedTime(new Date('2026-10-28T06:30:00Z'));
    const charges = (merchant: string, amounts: number[]) => amounts.map((amount, index) => bankRow({
      id: `${merchant}-${index}`, merchant, description: merchant, amount,
      date: new Date(Date.UTC(2026, 8 + index, 5)).toISOString(),
    }));
    await seedLedger(context, [
      ...charges('Acme Auto', [100, 100]), ...charges('Acme', [200, 200]),
      ...charges('Netflix', [90, 110]), ...charges('Acme Monthly', [90, 110]),
    ]);
    await page.goto('/subscriptions');
    const heading = (name: string) => page.getByRole('heading', { name, exact: true });
    const auto = page.locator('[data-slot="card"]').filter({ has: heading('Acme Auto') });
    await expect(auto).toContainText('95% confident');
    await expect(heading('Acme')).toBeVisible();
    await expect(heading('Netflix')).toHaveCount(0);
    await expect(heading('Acme Monthly')).toHaveCount(0);
    await expect(page.getByText(/₹300\/month total/)).toBeVisible();
    await auto.getByRole('button', { name: 'Not Recurring', exact: true }).click();
    await page.reload();
    await expect(page.getByText(/₹200\/month total/)).toBeVisible();
    await expect(heading('Acme')).toBeVisible();
    await expect(heading('Acme Auto')).toHaveCount(0);
  });

  const series = () => [7, 8, 9].map((month, index) => bankRow({ id: `live-recurring-${index}`,
    description: `किराना सेवा ${index + 1}`, merchant: 'किराना सेवा', amount: 100,
    date: new Date(Date.UTC(2026, month, 10)).toISOString(), category: 'utilities' }));

  test('non-Latin recurring results refresh after an edit and exclusions survive reload and rescan', async ({ page, context }) => {
    await setupTestContext(context);
    await page.clock.setFixedTime(new Date('2026-10-28T06:30:00Z'));
    await seedLedger(context, series());
    await page.goto('/dashboard');
    const summary = page.locator('[data-slot="card"]').filter({ has: page.getByRole('heading', { name: 'Recurring Payments', exact: true }) });
    await expect(summary).toContainText('₹100');
    await page.goto('/transactions');
    await page.getByRole('button', { name: 'Edit किराना सेवा 3', exact: true }).click();
    await page.locator('#edit-amount').fill('110');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(async () => (await getTransactionsFromStorage(page)).find(row => row.id === 'live-recurring-2')?.amount).toBe(110);
    await page.goto('/dashboard');
    await expect(summary).toContainText('₹110');
    await page.reload();
    await expect(summary).toContainText('₹110');
    await page.goto('/subscriptions');
    await expect(page.getByText('किराना सेवा', { exact: true })).toBeVisible();
    await expect(page.getByText('₹110/month', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Not Recurring', exact: true }).click();
    await expect(page.getByText('किराना सेवा', { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Rescan', exact: true }).click();
    await expect(page.getByText('किराना सेवा', { exact: true })).toHaveCount(0);
    await page.reload();
    await expect(page.getByText('किराना सेवा', { exact: true })).toHaveCount(0);
    await page.goto('/dashboard');
    await expect(summary).toContainText('No recurring payments detected');
  });

  test('failed recurring persistence hides the cached total and Rescan recovers', async ({ page, context }) => {
    await setupTestContext(context);
    await page.clock.setFixedTime(new Date('2026-10-28T06:30:00Z'));
    await seedLedger(context, series());
    await page.goto('/transactions');
    const patch = await page.evaluateHandle(() => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (key === 'recurring-storage') throw new DOMException('Synthetic recurring quota boundary', 'QuotaExceededError');
        return original.call(this, key, value);
      };
      return () => { Storage.prototype.setItem = original; };
    });
    await page.getByRole('button', { name: 'Edit किराना सेवा 3', exact: true }).click();
    await page.locator('#edit-amount').fill('110');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    // Client navigation retains the native storage boundary until restored below.
    await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
    const summary = page.locator('[data-slot="card"]').filter({ has: page.getByRole('heading', { name: 'Recurring Payments', exact: true }) });
    await expect(summary.getByRole('alert')).toContainText('could not be recalculated');
    await expect(summary).not.toContainText('₹100');
    await expect(summary).not.toContainText('₹110');
    await patch.evaluate(restore => restore());
    await patch.dispose();
    await summary.getByRole('button', { name: 'Rescan', exact: true }).click();
    await expect(summary.getByRole('alert')).toHaveCount(0);
    await expect(summary).toContainText('₹110');
  });

  test('Not Recurring excludes only the full label after reload and forced rescan', async ({ page, context }) => {
    await setupTestContext(context);
    await page.clock.setFixedTime(new Date('2026-10-28T06:30:00Z'));
    const rows = [6, 7, 8, 8, 9].map((month, index) => bankRow({
      id: `acme-${index}`, date: new Date(Date.UTC(2026, month, 10)).toISOString(),
      merchant: index >= 3 ? 'Acme' : 'Acme Ltd Subscription',
      description: 'Acme services', amount: 100, category: 'utilities',
    }));
    await seedLedger(context, rows.slice(0, 3));
    await page.goto('/subscriptions');
    await expect(page.getByRole('heading', { name: 'Acme Ltd Subscription' })).toBeVisible();
    await page.getByRole('button', { name: 'Not Recurring', exact: true }).click();
    const empty = page.getByRole('heading', { name: 'No recurring payments detected' });
    await expect(empty).toBeVisible();

    // Simulate the next statement reaching saved storage without changing exclusions.
    await page.evaluate(additional => {
      const ledger = JSON.parse(localStorage.getItem('transaction-storage') ?? 'null');
      ledger.state.transactions.push(...additional);
      localStorage.setItem('transaction-storage', JSON.stringify(ledger));
    }, rows.slice(3));
    await page.reload();
    const shortName = page.getByRole('heading', { name: 'Acme', exact: true });
    await expect(shortName).toBeVisible();
    await page.getByRole('button', { name: 'Rescan', exact: true }).click();
    await expect(shortName).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Acme Ltd Subscription' })).toHaveCount(0);
    await expect(page.getByText(/₹100\/month total/)).toBeVisible();
    expect((await getTransactionsFromStorage(page)).map(row => row.id).sort())
      .toEqual(['acme-0', 'acme-1', 'acme-2', 'acme-3', 'acme-4']);
  });
});
