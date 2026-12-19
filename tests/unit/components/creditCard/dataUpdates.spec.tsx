import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { CashbackSummaryCard } from '@/components/creditCard/CashbackSummaryCard';
import { RewardPointsCard } from '@/components/creditCard/RewardPointsCard';
import { CreditCardsGrid } from '@/components/creditCard/CreditCardDisplay';
import { RepaymentPlanner } from '@/components/creditCard/RepaymentPlanner';
import { TotalOutstandingWidget } from '@/components/creditCard/TotalOutstandingWidget';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { getCurrencyByCode } from '@/lib/parsers/currencyDetector';
import type { CreditCardStatement } from '@/types/creditCard';

const originalStore = useCreditCardStore.getState();
function statement(overrides: Partial<CreditCardStatement> = {}): CreditCardStatement {
  return { id: 'first', fileName: 'fixture', parseDate: new Date(2026, 8, 2),
    cardIssuer: 'Example', cardLastFour: '1234', statementDate: new Date(2026, 8, 2),
    statementPeriod: { start: new Date(2026, 7, 3), end: new Date(2026, 8, 1) },
    paymentDueDate: new Date(2026, 8, 22), totalDue: 1000, minimumDue: 100,
    creditLimit: 10000, availableCredit: 9000, previousBalance: 500,
    purchasesAndCharges: 1000, paymentsReceived: 500, interestCharged: 10,
    isPaid: false, cashbackEarned: 125,
    rewardPoints: { openingBalance: 800, earned: 250, redeemed: 50, expired: 0, closingBalance: 1000 },
    ...overrides };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 9, 17, 12));
  useCreditCardStore.setState({ ...originalStore, statements: [] });
  useSettingsStore.setState({ currency: getCurrencyByCode('INR')! });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers();
  useCreditCardStore.setState({ ...originalStore, statements: [] }); });

describe('statement consumers update while mounted', () => {
  it('updates the actual card, amount and paid state and activates the next bill at midnight', () => {
    const { container } = render(<CreditCardsGrid />);
    expect(container.textContent).toBe('');
    act(() => useCreditCardStore.getState().addStatement(statement()));
    expect(screen.getByText('₹1,000')).toBeTruthy();
    act(() => useCreditCardStore.getState().updateStatement('first', { totalDue: 1500 }));
    expect(screen.getByText('₹1,500')).toBeTruthy();
    act(() => useCreditCardStore.getState().markStatementPaid('first', new Date(), 1500));
    expect(screen.getByText('Paid')).toBeTruthy();
    act(() => useCreditCardStore.getState().updateStatement('first', { isPaid: false }));
    expect(screen.getByRole('button', { name: 'Mark Paid' })).toBeTruthy();
    act(() => useCreditCardStore.getState().addStatement(statement({ id: 'next',
      statementDate: new Date(2026, 9, 18), totalDue: 9000 })));
    expect(screen.getByText('₹1,500')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(12 * 60 * 60 * 1000); });
    expect(screen.getByText('₹9,000')).toBeTruthy();
    expect(screen.queryByText('₹1,500')).toBeNull();
    act(() => useCreditCardStore.setState({ statements: [] }));
    expect(container.textContent).toBe('');
  });

  it('labels the displayed value correctly when points are missing, zero or reported', () => {
    const points = { openingBalance: null, earned: 10, redeemed: null, expired: null, closingBalance: null };
    useCreditCardStore.setState({ statements: [statement({ rewardPoints: points, cashbackEarned: 75 })] });
    render(<CreditCardsGrid />);
    fireEvent.click(screen.getByRole('button', { name: 'Show details for Example 1234' }));
    expect(screen.getByText('Cashback').parentElement?.textContent).toContain('₹75');
    act(() => useCreditCardStore.getState().updateStatement('first', { cashbackEarned: 0 }));
    expect(screen.getByText('Cashback').parentElement?.textContent).toContain('₹0');
    act(() => useCreditCardStore.getState().updateStatement('first', { rewardPoints: { ...points, closingBalance: 0 } }));
    expect(screen.getByText('Rewards').parentElement?.textContent).toContain('0 pts');
    act(() => useCreditCardStore.getState().updateStatement('first', { rewardPoints: { ...points, closingBalance: 123 } }));
    expect(screen.getByText('Rewards').parentElement?.textContent).toContain('123 pts');
    act(() => useCreditCardStore.getState().updateStatement('first', { rewardPoints: points, cashbackEarned: null }));
    expect(screen.getByText('Rewards').parentElement?.textContent).toContain('Not available');
  });

  it('refreshes displayed rewards after a correction, a later bill and clearing the history', () => {
    const { container } = render(<><CashbackSummaryCard /><RewardPointsCard /></>);
    act(() => useCreditCardStore.getState().addStatement(statement()));
    expect(container.textContent).toContain('₹125');
    expect(container.textContent).toContain('1,000 pts');
    act(() => useCreditCardStore.getState().updateStatement('first', { cashbackEarned: 250 }));
    expect(container.textContent).toContain('₹250');
    expect(container.textContent).not.toContain('₹125');
    act(() => useCreditCardStore.getState().addStatement(statement({ id: 'latest',
      statementDate: new Date(2026, 9, 2), cashbackEarned: 50,
      rewardPoints: { openingBalance: 1000, earned: 1000, redeemed: 0, expired: 0, closingBalance: 2000 } })));
    expect(container.textContent).toContain('₹300');
    expect(container.textContent).toContain('2,000 pts');
    const rewards = container.textContent;
    act(() => useCreditCardStore.getState().markStatementPaid('latest', new Date(), 1000));
    expect(container.textContent).toBe(rewards);
    act(() => useCreditCardStore.getState().updateStatement('latest', { isPaid: false }));
    expect(container.textContent).toBe(rewards);
    act(() => useCreditCardStore.getState().clearStatements());
    expect(screen.getByText('No Cashback Data')).toBeTruthy();
    expect(screen.getByText('No Reward Points Data')).toBeTruthy();
    expect(container.textContent).not.toMatch(/₹300|2,000 pts/);
  });

  it('excludes future rewards until the statement day and refreshes both cards at midnight', () => {
    useCreditCardStore.getState().addStatements([statement(), statement({ id: 'next',
      statementDate: new Date(2026, 9, 18), cashbackEarned: 14,
      rewardPoints: { openingBalance: 1000, earned: 34, redeemed: 0, expired: null, closingBalance: 1034 } })]);
    const { container } = render(<><CashbackSummaryCard /><RewardPointsCard /></>);
    expect(container.textContent).toContain('₹125');
    expect(container.textContent).toContain('1,000 pts');
    expect(container.textContent).toMatch(/future.dated/i);
    act(() => { vi.advanceTimersByTime(12 * 60 * 60 * 1000); });
    expect(container.textContent).toContain('₹139');
    expect(container.textContent).toContain('1,034 pts');
    expect(container.textContent).not.toMatch(/future.dated/i);
  });

  it.each(['INR', 'USD'])('summary money uses configured %s while points stay non-monetary', code => {
    const currency = getCurrencyByCode(code)!;
    useSettingsStore.setState({ currency });
    render(<><section data-testid="cashback"><CashbackSummaryCard /></section>
      <section data-testid="points"><RewardPointsCard /></section>
      <section data-testid="debt"><TotalOutstandingWidget /></section>
      <section data-testid="cards"><CreditCardsGrid /></section></>);
    act(() => useCreditCardStore.getState().addStatement(statement()));
    const cashback = screen.getByTestId('cashback');
    const points = screen.getByTestId('points');
    const debt = screen.getByTestId('debt');
    expect(cashback.textContent).toContain(`${currency.symbol}125`);
    expect(debt.textContent).toContain(`${currency.symbol}1,000`);
    expect(points.textContent).toContain('1,000 pts');
    expect(points.textContent).not.toContain(currency.symbol);
    act(() => useCreditCardStore.getState().updateStatement('first', { totalDue: 1500,
      cashbackEarned: 250, rewardPoints: { openingBalance: 800, earned: 1250, redeemed: 50, expired: 0, closingBalance: 2000 } }));
    expect(cashback.textContent).toContain(`${currency.symbol}250`);
    expect(debt.textContent).toContain(`${currency.symbol}1,500`);
    expect(points.textContent).toContain('2,000 pts');
    const beforeRewards = [cashback.textContent, points.textContent];
    act(() => useCreditCardStore.getState().markStatementPaid('first', new Date(), 1500));
    expect(debt.textContent).toContain(`${currency.symbol}0`);
    expect([cashback.textContent, points.textContent]).toEqual(beforeRewards);
    expect(screen.getByTestId('cards').textContent).toContain('Paid');
    act(() => useCreditCardStore.getState().updateStatement('first', { isPaid: false }));
    expect(debt.textContent).toContain(`${currency.symbol}1,500`);
    act(() => useCreditCardStore.getState().addStatement(statement({ id: 'next',
      statementDate: new Date(2026, 9, 2), cashbackEarned: 50,
      rewardPoints: { openingBalance: 2000, earned: 1000, redeemed: 0, expired: 0, closingBalance: 3000 } })));
    expect(cashback.textContent).toContain(`${currency.symbol}300`);
    expect(points.textContent).toContain('3,000 pts');
    act(() => useCreditCardStore.setState({ statements: [] }));
    expect(within(points).getByText('No Reward Points Data')).toBeTruthy();
    expect(debt.textContent).toBe('');
    expect(within(cashback).getByText('No Cashback Data')).toBeTruthy();
    expect(screen.getByTestId('cards').textContent).toBe('');
  });

  it('payment planning retains the entered amount and updates the eligible debt after payment status changes', () => {
    useCreditCardStore.getState().addStatement(statement());
    render(<RepaymentPlanner />);
    const monthly = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Monthly payment budget' });
    fireEvent.change(monthly(), { target: { value: '300' } });
    const result = () => screen.queryByRole('region', { name: 'Your estimated result' });
    const initial = result()?.textContent;
    expect(initial).toContain('Debt-free by');
    act(() => useCreditCardStore.getState().markStatementPaid('first', new Date(), 1000));
    expect(result()).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('paid or zero');
    act(() => useCreditCardStore.getState().updateStatement('first', { isPaid: false }));
    expect(result()?.textContent).toBe(initial);
    expect(monthly().value).toBe('300');
  });
});
