import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { DueDatesList } from '@/components/creditCard/DueDatesList';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { useSettingsStore } from '@/lib/store/settingsStore';
import type { CreditCardStatement } from '@/types/creditCard';

const pastDueNotice = 'Due date passed';

function statement(overrides: Partial<CreditCardStatement> = {}): CreditCardStatement {
  return { id: 'oct', fileName: 'fixture', parseDate: new Date(2026, 9, 2),
    cardIssuer: 'Example', cardLastFour: '1234', statementDate: new Date(2026, 9, 2),
    paymentDueDate: new Date(2026, 9, 15), statementPeriod: { start: null, end: null },
    totalDue: 1000, minimumDue: 100, creditLimit: 10000, availableCredit: null,
    previousBalance: null, paymentsReceived: null, purchasesAndCharges: null,
    isPaid: false, ...overrides };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 9, 16, 12));
  useCreditCardStore.setState({ statements: [statement()] });
  useSettingsStore.setState({ currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' } });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('DueDatesList follows saved payment status while mounted', () => {
  it('restores an unpaid bill, payment button and overdue warning after marking paid then unpaid', () => {
    const markPaid = vi.spyOn(useCreditCardStore.getState(), 'markStatementPaid');
    render(<DueDatesList />);
    expect(screen.getByText(pastDueNotice)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Due date passed — payment not confirmed' })).toBeTruthy();
    expect(screen.queryByText('A due date has passed. Check whether payment was made and update its Paid status.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Paid' }));
    expect(markPaid).toHaveBeenCalledWith('oct', new Date(), 1000);
    expect(useCreditCardStore.getState().statements[0].isPaid).toBe(true);
    expect(screen.getByText('No upcoming payments')).toBeTruthy();
    act(() => useCreditCardStore.getState().updateStatement('oct', {
      isPaid: false, paidDate: undefined, paidAmount: undefined,
    }));
    expect(screen.getByText('Example ****1234')).toBeTruthy();
    expect(screen.getByText('₹1,000')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Paid' })).toBeTruthy();
    expect(screen.getByText(pastDueNotice)).toBeTruthy();
  });

  it('does not carry a paid status into a newer unpaid statement for the same card', () => {
    render(<DueDatesList />);
    fireEvent.click(screen.getByRole('button', { name: 'Paid' }));
    act(() => useCreditCardStore.getState().addStatement(statement({ id: 'nov',
      statementDate: new Date(2026, 10, 2), paymentDueDate: new Date(2026, 10, 22), totalDue: 2500 })));
    expect(screen.queryByRole('button', { name: 'Paid' })).toBeNull();
    expect(screen.queryByText('All statements are up to date')).toBeNull();
    act(() => {
      vi.setSystemTime(new Date(2026, 10, 2, 9));
      window.dispatchEvent(new Event('focus'));
    });
    expect(screen.getByText('₹2,500')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Paid' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Paid' }));
    expect(useCreditCardStore.getState().statements.find(s => s.id === 'nov')?.isPaid).toBe(true);
    expect(screen.getByText('No upcoming payments')).toBeTruthy();
  });

  it('keeps other cards unpaid and restores the changed card independently', () => {
    useCreditCardStore.getState().addStatement(statement({ id: 'second', cardLastFour: '5678',
      totalDue: 500, paymentDueDate: new Date(2026, 9, 20) }));
    render(<DueDatesList />);
    const first = screen.getByText('Example ****1234').closest('.rounded-lg');
    if (!(first instanceof HTMLElement)) throw new Error('Expected the first card payment row');
    fireEvent.click(within(first).getByRole('button', { name: 'Paid' }));
    expect(screen.queryByText('Example ****1234')).toBeNull();
    expect(screen.getByText('Example ****5678')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Paid' })).toHaveLength(1);
    expect(screen.queryByText(pastDueNotice)).toBeNull();
    act(() => useCreditCardStore.getState().updateStatement('oct', { isPaid: false }));
    expect(screen.getAllByRole('button', { name: 'Paid' })).toHaveLength(2);
    expect(useCreditCardStore.getState().statements.find(s => s.id === 'second')?.isPaid).toBe(false);
    expect(screen.getByText(pastDueNotice)).toBeTruthy();
  });

  it('updates compact mode from the store without a remount', () => {
    render(<DueDatesList compact />);
    expect(screen.getByText('₹1,000')).toBeTruthy();
    act(() => useCreditCardStore.getState().markStatementPaid('oct', new Date(), 1000));
    expect(screen.getByText('All caught up!')).toBeTruthy();
    act(() => useCreditCardStore.getState().updateStatement('oct', { isPaid: false, totalDue: 1500 }));
    expect(screen.getByText('₹1,500')).toBeTruthy();
    expect(screen.queryByText('All caught up!')).toBeNull();
    act(() => useCreditCardStore.setState({ statements: [] }));
    expect(screen.getByText('All caught up!')).toBeTruthy();
  });

  it('retains the payment action for an unpaid statement with missing date or amounts', () => {
    useCreditCardStore.setState({ statements: [statement({ paymentDueDate: null,
      totalDue: null, minimumDue: null })] });
    render(<DueDatesList />);
    expect(screen.getAllByText('Due date not available').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'Paid' }));
    expect(useCreditCardStore.getState().statements[0].isPaid).toBe(true);
    expect(useCreditCardStore.getState().statements[0].paidAmount).toBeUndefined();
    expect(screen.getByText('No upcoming payments')).toBeTruthy();
  });
});
