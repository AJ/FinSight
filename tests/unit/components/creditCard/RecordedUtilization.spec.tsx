import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { CreditUtilizationCard } from '@/components/creditCard/CreditUtilizationCard';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import type { CreditCardStatement } from '@/types/creditCard';
import { useSettingsStore } from '@/lib/store/settingsStore';

function card(input: Partial<CreditCardStatement> = {}): CreditCardStatement {
  return { id: 'a', fileName: 'synthetic', parseDate: new Date(2025, 10, 2), cardIssuer: 'Example', cardLastFour: '1234',
    statementDate: new Date(2025, 10, 2), paymentDueDate: null, statementPeriod: { start: null, end: null },
    totalDue: 100, minimumDue: null, creditLimit: 1000, availableCredit: null, previousBalance: null,
    purchasesAndCharges: null, paymentsReceived: null, isPaid: false, ...input };
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); useCreditCardStore.setState({ statements: [] }); });

it('labels old single-card utilization as recorded without date noise and reacts to paid-state changes', () => {
  vi.useFakeTimers({ now: new Date(2026, 9, 15) });
  useCreditCardStore.setState({ statements: [card()] });
  render(<CreditUtilizationCard />);
  expect(screen.getByText('Recorded Credit Utilization')).toBeTruthy();
  expect(screen.getByText('10%')).toBeTruthy();
  expect(screen.queryByText(/Statement date:/i)).toBeNull();
  expect(screen.getByRole('button', { name: 'About recorded utilization' })).toBeTruthy();
  act(() => useCreditCardStore.getState().updateStatement('a', { isPaid: true }));
  expect(screen.getByText('0%')).toBeTruthy();
});

it('retains each card identity and missing-input explanation without date labels', () => {
  useCreditCardStore.setState({ statements: [card(), card({ id: 'b', cardLastFour: '5678', totalDue: null,
    statementDate: null, statementPeriod: { start: null, end: new Date(2025, 9, 31) } })] });
  render(<CreditUtilizationCard />);
  expect(screen.getByText('Example ****1234')).toBeTruthy();
  expect(screen.getByText('Example ****5678')).toBeTruthy();
  expect(screen.queryByText(/Statement period end:/i)).toBeNull();
  expect(screen.getByRole('heading', { name: 'Per Card', level: 3 })).toBeTruthy();
  expect(screen.getByText('Amount due missing')).toBeTruthy();
  expect(screen.getByText('Based on 1 of 2 cards; incomplete.')).toBeTruthy();
});

it('provides a keyboard-focusable React tooltip explaining recorded rather than live utilization', async () => {
  useCreditCardStore.setState({ statements: [card()] });
  render(<CreditUtilizationCard />);
  fireEvent.focus(screen.getByRole('button', { name: 'About recorded utilization' }));
  expect((await screen.findByRole('tooltip')).textContent).toContain('this is not live utilization');
});

it('shows each card outstanding and limit, preserves zero, and updates the numbers without remounting', () => {
  useSettingsStore.setState({ currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' } });
  useCreditCardStore.setState({ statements: [card(), card({ id: 'b', cardLastFour: '5678', totalDue: 400, creditLimit: 2000 })] });
  render(<CreditUtilizationCard />);
  const first = within(screen.getByRole('group', { name: 'Recorded utilization for Example ****1234' }));
  const second = within(screen.getByRole('group', { name: 'Recorded utilization for Example ****5678' }));
  expect(first.getByText('₹100 / ₹1,000')).toBeTruthy();
  expect(first.getByText('10%')).toBeTruthy();
  expect(second.getByText('₹400 / ₹2,000')).toBeTruthy();
  expect(second.getByText('20%')).toBeTruthy();
  // Percent and amounts share their own row, separate from the card identity.
  expect(first.getByText('10%').parentElement).toBe(first.getByText('₹100 / ₹1,000').parentElement);
  expect(first.getByText('10%').parentElement).not.toBe(first.getByText('Example ****1234').parentElement);
  expect(first.getByRole('progressbar')).toBeTruthy();
  act(() => useCreditCardStore.getState().updateStatement('b', { isPaid: true }));
  expect(second.getByText('₹0 / ₹2,000')).toBeTruthy();
  expect(second.getByText('0%')).toBeTruthy();
  act(() => useCreditCardStore.getState().updateStatement('a', { creditLimit: 0 }));
  expect(first.getByText('₹100 / ₹0')).toBeTruthy();
  expect(first.getByText('Credit limit must be greater than zero')).toBeTruthy();
});

it('labels unknown per-card amounts as unavailable instead of inventing zero values', () => {
  useSettingsStore.setState({ currency: { code: 'USD', symbol: '$', name: 'US Dollar' } });
  useCreditCardStore.setState({ statements: [card({ totalDue: null, creditLimit: null })] });
  render(<CreditUtilizationCard />);
  const row = within(screen.getByRole('group', { name: 'Recorded utilization for Example ****1234' }));
  expect(row.getByText('Unavailable / Unavailable')).toBeTruthy();
  expect(row.getByText('Unavailable')).toBeTruthy();
  expect(row.queryByText(/\$0/)).toBeNull();
  act(() => useCreditCardStore.getState().updateStatement('a', { totalDue: 50, creditLimit: 500 }));
  // Once complete, the single-card aggregate shows the same underlying amounts.
  expect(screen.getByText('$50 / $500')).toBeTruthy();
});

it.each([
  [99, '9.9%', 'Excellent'], [100, '10%', 'Good'],
  [299, '29.9%', 'Good'], [300, '30%', 'Fair'],
  [499, '49.9%', 'Fair'], [500, '50%', 'High'],
  [99.99, '<10%', 'Excellent'], [0.01, '<1%', 'Excellent'],
  [1000.01, '>100%', 'High'], [1250, '125%', 'High'],
] as const)('shows the right side of the boundary for %s outstanding', (totalDue, percent, tier) => {
  useCreditCardStore.setState({ statements: [card({ totalDue })] });
  render(<CreditUtilizationCard />);
  expect(screen.getByText(percent)).toBeTruthy();
  expect(screen.getByText(tier)).toBeTruthy();
  const bar = screen.getByRole('progressbar', { name: 'Overall credit utilization' });
  expect(bar.getAttribute('aria-valuetext')).toBe(percent);
  expect(Number(bar.getAttribute('aria-valuenow'))).toBeCloseTo(Math.min(totalDue / 10, 100));
  expect(bar.getAttribute('data-state')).not.toBe('indeterminate');
});

it('shows a single malformed saved identifier safely without combining its figures', async () => {
  localStorage.setItem('credit-card-storage', JSON.stringify({
    state: { statements: [{ ...card(), cardLastFour: 1234 }] }, version: 0,
  }));
  await useCreditCardStore.persist.rehydrate();
  render(<CreditUtilizationCard />);
  expect(screen.getByText('Utilization cannot be calculated')).toBeTruthy();
  const details = within(screen.getByRole('group', { name: 'Recorded utilization for Example · Identity unavailable' }));
  expect(details.getByText('10%')).toBeTruthy();
  expect(details.getByText(/100 \/ .*1,000/)).toBeTruthy();
  expect(screen.getAllByRole('progressbar')).toHaveLength(1);
  expect(screen.queryByText(/1234/)).toBeNull();
});

it('does not show a rating or a zero balance for a future-only statement', () => {
  vi.useFakeTimers({ now: new Date(2025, 10, 1) });
  useCreditCardStore.setState({ statements: [card()] });
  render(<CreditUtilizationCard />);
  expect(screen.getByText(/future-dated/i)).toBeTruthy();
  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(screen.queryByText('Excellent')).toBeNull();
});
