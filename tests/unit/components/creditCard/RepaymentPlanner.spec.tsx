import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RepaymentPlanner } from '@/components/creditCard/RepaymentPlanner';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { paymentStatement } from '../../creditCard/paymentFixture';

beforeEach(() => {
  useSettingsStore.setState({ currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' } });
  useCreditCardStore.setState({ statements: [paymentStatement({ totalDue: 42750, minimumDue: 2140, apr: 0.408 })] });
});
afterEach(() => { cleanup(); useCreditCardStore.setState({ statements: [] }); });
const monthly = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Monthly payment budget' });
const lump = () => screen.getByRole('textbox', { name: /^Lump-sum payment/ });
const results = () => screen.getByRole('region', { name: 'Repayment results' });

it('does not report future balances as paid and refreshes the planning date when the bill becomes current', () => {
  vi.useFakeTimers({ now: new Date(2026, 9, 1, 23, 59) });
  try {
    useCreditCardStore.setState({ statements: [paymentStatement({ totalDue: 1200 })] });
    render(<RepaymentPlanner />);
    expect(screen.queryByText(/paid or zero/)).toBeNull();
    expect(screen.queryByLabelText('Monthly payment budget')).toBeNull();
    expect(screen.getByText(/future-dated/i)).toBeTruthy();
    act(() => { vi.advanceTimersByTime(60000); });
    expect(screen.getByText('₹1,200')).toBeTruthy();
    expect(screen.getByText('Estimate starts 2 Oct 2026')).toBeTruthy();
    expect(monthly()).toBeTruthy();
  } finally {
    cleanup();
    vi.useRealTimers();
  }
});

it('uses one combined planner and changes the recurring estimate when the monthly budget changes', () => {
  const before = useCreditCardStore.getState().statements;
  render(<RepaymentPlanner />);
  expect(screen.getAllByText('.00')).toHaveLength(2);
  expect(within(results()).getByRole('status').textContent).toContain('Enter a monthly budget');
  expect(results().className).toContain('items-center justify-center text-center');
  fireEvent.change(monthly(), { target: { value: '2140' } });
  expect(results().className).not.toContain('items-center');
  const selected = screen.getByRole('region', { name: 'Your estimated result' });
  expect(within(selected).getByText('35 monthly payments.')).toBeTruthy();
  fireEvent.change(monthly(), { target: { value: '4280' } });
  expect(within(selected).queryByText('35 monthly payments.')).toBeNull();
  fireEvent.change(lump(), { target: { value: '5000' } });
  expect(within(selected).getByText('₹7,902.72')).toBeTruthy();
  expect(within(selected).getByText('₹50,652.72')).toBeTruthy();
  const baseline = screen.getByRole('region', { name: 'Repeating today’s recorded minimums' });
  expect(within(baseline).getByText('₹72,771.21')).toBeTruthy();
  expect(within(baseline).getByText('35 monthly payments.')).toBeTruthy();
  expect(useCreditCardStore.getState().statements).toBe(before);
});

it('blocks typing punctuation and rejects decimal paste without changing or rounding the entered value', async () => {
  render(<RepaymentPlanner />);
  const user = userEvent.setup();
  await user.type(monthly(), '4280');
  await user.type(monthly(), '.');
  expect(monthly().value).toBe('4280');
  await user.paste('1.50');
  expect(monthly().value).toBe('4280');
  expect(monthly().getAttribute('aria-invalid')).toBe('true');
  expect(screen.getByRole('alert').textContent).toContain('whole currency units');
  expect(screen.queryByRole('region', { name: 'Your estimated result' })).toBeNull();
  await user.clear(monthly());
  await user.paste('5000');
  expect(monthly().value).toBe('5000');
  expect(monthly().getAttribute('aria-invalid')).toBe('false');
});

it('keeps the shortfall input visible, suppresses forecasts and can recover without reimport', () => {
  render(<RepaymentPlanner />);
  fireEvent.change(monthly(), { target: { value: '1000' } });
  expect(monthly().value).toBe('1000');
  expect(within(results()).getByText(/shortfall of ₹1,140/)).toBeTruthy();
  expect(results().className).toContain('items-center justify-center text-center');
  expect(screen.queryByText(/Payment breakdown/)).toBeNull();
  expect(within(results()).queryByText('Debt-free by')).toBeNull();
  fireEvent.change(monthly(), { target: { value: '3000' } });
  expect(results().className).not.toContain('items-center');
  expect(screen.getByText(/Payment breakdown/)).toBeTruthy();
  expect(within(results()).getAllByText('Debt-free by')).toHaveLength(2);
});

it('shows full prose assumptions and clear one-time/monthly allocation headings', () => {
  render(<RepaymentPlanner />);
  fireEvent.change(monthly(), { target: { value: '4280' } });
  fireEvent.change(lump(), { target: { value: '5000' } });
  fireEvent.click(screen.getByText(/Payment breakdown/));
  expect(screen.getByRole('columnheader', { name: 'Lump sum now' })).toBeTruthy();
  expect(screen.getByRole('columnheader', { name: 'First monthly allocation' })).toBeTruthy();
  fireEvent.click(screen.getByText('How this estimate works'));
  expect(screen.getByText(/Your total monthly budget stays the same as cards clear/)).toBeTruthy();
  expect(screen.getByText(/Your total monthly budget stays the same as cards clear/).parentElement?.className).toContain('w-full');
  expect(screen.getByText(/including a residual below one unit/)).toBeTruthy();
});

it('distinguishes unavailable savings from zero interest after correcting the APR', () => {
  useCreditCardStore.setState({ statements: [paymentStatement({ totalDue: 100, minimumDue: 1, apr: 0.36 })] });
  render(<RepaymentPlanner />);
  fireEvent.change(monthly(), { target: { value: '1' } });
  expect(within(results()).queryByText('Debt-free by')).toBeNull();
  expect(screen.getByText(/Payment breakdown/)).toBeTruthy();
  fireEvent.change(lump(), { target: { value: '90' } });
  expect(within(results()).getByText('Debt-free by')).toBeTruthy();
  expect(results().textContent).toContain('require both scenarios to complete');
  act(() => useCreditCardStore.getState().updateStatement('statement', { apr: 0 }));
  expect(results().textContent).not.toContain('require both scenarios to complete');
  expect(screen.getByLabelText('Plan comparison').textContent).toContain('₹0');
  fireEvent.click(screen.getByText(/Payment breakdown/));
  expect(screen.getByText('0.0%')).toBeTruthy();
  expect(screen.queryByText(/assumed/i, { selector: 'td' })).toBeNull();
});

it('updates when statements change and does not invent partial forecasts for unknown card inputs', async () => {
  render(<RepaymentPlanner />);
  fireEvent.change(monthly(), { target: { value: '4280' } });
  act(() => useCreditCardStore.getState().updateStatement('statement', { minimumDue: null }));
  expect(within(results()).getByText(/complete plan needs every card/)).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Your estimated result' })).toBeNull();
  act(() => useCreditCardStore.getState().updateStatement('statement', { minimumDue: 2140, apr: undefined }));
  await act(async () => { await useCreditCardStore.persist.rehydrate(); });
  expect(monthly().value).toBe('4280');
  expect(within(results()).getByRole('region', { name: 'Your estimated result' })).toBeTruthy();
  fireEvent.click(screen.getByText(/Payment breakdown/));
  expect(screen.getByText(/40.8% \(assumed\)/)).toBeTruthy();
});

it('displays zero balances without payment controls, and leaves saved payment state untouched', () => {
  useCreditCardStore.setState({ statements: [paymentStatement({ isPaid: true })] });
  render(<RepaymentPlanner />);
  expect(screen.getByRole('status').textContent).toContain('paid or zero');
  expect(screen.queryByRole('textbox')).toBeNull();
});

it('handles multiple cards, strategy changes and excess lump sums', () => {
  useCreditCardStore.setState({ statements: [
    paymentStatement({ id: 'a', cardIssuer: 'High', totalDue: 1000, minimumDue: 100, apr: 0.24 }),
    paymentStatement({ id: 'b', cardIssuer: 'Small', totalDue: 500, minimumDue: 50, apr: 0 }),
  ] });
  render(<RepaymentPlanner />);
  fireEvent.change(monthly(), { target: { value: '200' } });
  fireEvent.change(lump(), { target: { value: '300' } });
  fireEvent.click(screen.getByText(/Payment breakdown/));
  const table = screen.getByRole('table');
  expect(within(table).getAllByText('₹300')).toHaveLength(1);
  fireEvent.click(screen.getByRole('radio', { name: 'Snowball' }));
  expect(within(screen.getByRole('row', { name: /Small/ })).getByText('₹300')).toBeTruthy();
  fireEvent.change(lump(), { target: { value: '2000' } });
  expect(screen.getByText(/Unused lump sum: ₹500/)).toBeTruthy();
  expect(screen.getByText('Cleared by the lump sum')).toBeTruthy();
});

it('clears entered budgets when currency changes instead of pretending to convert them', () => {
  render(<RepaymentPlanner />);
  fireEvent.change(monthly(), { target: { value: '4280' } });
  act(() => useSettingsStore.setState({ currency: { code: 'JPY', symbol: '¥', name: 'Japanese Yen' } }));
  expect(monthly().value).toBe('');
  expect(screen.queryByText('.00')).toBeNull();
});

it('places zero-budget validation beside the monthly input, not in the results', () => {
  render(<RepaymentPlanner />);
  fireEvent.change(monthly(), { target: { value: '0' } });
  const error = screen.getByRole('alert');
  expect(error.textContent).toBe('Enter a monthly budget greater than zero.');
  expect(monthly().getAttribute('aria-invalid')).toBe('true');
  expect(monthly().getAttribute('aria-describedby')).toContain(error.id);
  expect(monthly().parentElement?.parentElement?.contains(error)).toBe(true);
  expect(results().contains(error)).toBe(false);
  expect(screen.queryByText(/Enter a positive whole-unit/)).toBeNull();
  fireEvent.change(monthly(), { target: { value: '4280' } });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('region', { name: 'Your estimated result' })).toBeTruthy();
});

it('places invalid lump-sum entry beside that input and accepts zero or empty as no lump sum', () => {
  render(<RepaymentPlanner />);
  fireEvent.change(monthly(), { target: { value: '4280' } });
  fireEvent.change(lump(), { target: { value: '1.50' } });
  const error = screen.getByRole('alert');
  expect(lump().getAttribute('aria-invalid')).toBe('true');
  expect(lump().getAttribute('aria-describedby')).toContain(error.id);
  expect(lump().parentElement?.parentElement?.contains(error)).toBe(true);
  expect(monthly().getAttribute('aria-invalid')).toBe('false');
  expect(results().contains(error)).toBe(false);
  fireEvent.change(lump(), { target: { value: '0' } });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('region', { name: 'Your estimated result' })).toBeTruthy();
  fireEvent.change(lump(), { target: { value: '' } });
  expect(screen.queryByRole('alert')).toBeNull();
});

it('shows amount-range errors at the input and saved-data problems separately', () => {
  render(<RepaymentPlanner />);
  fireEvent.change(monthly(), { target: { value: '999999999999999999999' } });
  expect(screen.getByRole('alert').textContent).toContain('supported calculation range');
  fireEvent.change(monthly(), { target: { value: '4280' } });
  act(() => useCreditCardStore.getState().updateStatement('statement', { minimumDue: 50000 }));
  expect(within(results()).getByRole('status').textContent).toContain('recorded card balances, minimum payments or APRs');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(monthly().getAttribute('aria-invalid')).toBe('false');
});
