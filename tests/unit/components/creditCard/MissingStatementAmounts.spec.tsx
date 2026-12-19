import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CreditUtilizationCard } from '@/components/creditCard/CreditUtilizationCard';
import { TotalOutstandingWidget } from '@/components/creditCard/TotalOutstandingWidget';
import { NetPositionWidget } from '@/components/creditCard/NetPositionWidget';
import { CashbackSummaryCard } from '@/components/creditCard/CashbackSummaryCard';
import { RewardPointsCard } from '@/components/creditCard/RewardPointsCard';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useSettingsStore } from '@/lib/store/settingsStore';
import type { CreditCardStatement } from '@/types/creditCard';

function statement(overrides: Partial<CreditCardStatement> = {}): CreditCardStatement {
  return { id: 'card-a', fileName: 'amount-check', parseDate: new Date('2026-04-01'), cardIssuer: 'Example',
    cardLastFour: '1234', statementDate: new Date('2026-04-01'), paymentDueDate: null,
    statementPeriod: { start: null, end: null }, totalDue: 1000, minimumDue: 100, creditLimit: 10000,
    availableCredit: null, previousBalance: null, purchasesAndCharges: null, paymentsReceived: null,
    isPaid: false, ...overrides };
}

beforeEach(() => {
  useSettingsStore.setState({ currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' } });
  useCreditCardStore.setState({ statements: [] });
  useTransactionStore.setState({ transactions: [], bankSummaries: [] });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('missing statement amounts in actual mounted components', () => {
  it('the Rewards tab retains unknown values without positive numeric styling', () => {
    useCreditCardStore.getState().addStatement(statement({ cashbackEarned: null }));
    const { container } = render(<><CashbackSummaryCard /><RewardPointsCard /></>);
    expect(container.textContent).toContain('Known cashback subtotal');
    expect(container.textContent).toContain('Not available');
    expect(container.textContent).toContain('Points balance unavailable');
    expect(container.textContent).toContain('Expiry information not reported.');
    for (const amount of screen.getAllByText('Not available')) {
      expect(amount.classList.contains('text-success')).toBe(false);
    }
    expect(container.textContent).not.toMatch(/₹0|0 pts/);
  });
  it('outstanding retains unknown cards and updates without remounting', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 3, 2) });
    useCreditCardStore.getState().addStatements([statement(), statement({ id: 'card-b', cardLastFour: '5678', totalDue: null })]);
    const { container } = render(<TotalOutstandingWidget />);
    expect(container.textContent).toContain('Known outstanding subtotal');
    expect(container.textContent).toContain('Example ****5678: Amount due not available');
    expect(container.textContent).toContain('₹1,000');
    act(() => useCreditCardStore.getState().updateStatement('card-b', { totalDue: 500 }));
    expect(container.textContent).toContain('₹1,500');
    expect(container.textContent).not.toContain('Known outstanding subtotal');
    expect(container.textContent).not.toContain('Amount due not available');
  });

  it('unknown utilization has no false zero bar or Excellent label and reacts to corrected input', () => {
    useCreditCardStore.getState().addStatement(statement({ totalDue: null }));
    const { container } = render(<CreditUtilizationCard />);
    expect(container.textContent).toContain('Utilization cannot be calculated');
    expect(container.textContent).toContain('Amount due missing');
    expect(container.textContent).not.toContain('Excellent');
    expect(container.querySelectorAll('[role="progressbar"]')).toHaveLength(0);
    act(() => useCreditCardStore.getState().updateStatement('card-a', { totalDue: 0 }));
    expect(container.textContent).toContain('0%');
    expect(container.textContent).toContain('Excellent');
    expect(container.querySelectorAll('[role="progressbar"]')).toHaveLength(1);
  });

  it('net position retains its known value and missing-card identity', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 3, 2) });
    useTransactionStore.setState({ bankSummaries: [{ id: 'bank', accountNumber: null, bankName: null,
      statementDate: '2026-04-01', statementPeriodStart: null, statementPeriodEnd: null,
      openingBalance: null, closingBalance: 5000 }] });
    useCreditCardStore.getState().addStatements([statement(), statement({ id: 'card-b', cardLastFour: '5678', totalDue: null })]);
    const { container } = render(<NetPositionWidget />);
    expect(container.textContent).toContain('₹4,000');
    expect(container.textContent).toContain('Example ****5678');
    expect(container.textContent).toContain('Unavailable');
    expect(container.textContent).toContain('Partial');
    fireEvent.click(screen.getByRole('button', { name: 'Example ****5678 details' }));
    expect((await screen.findByRole('tooltip')).textContent).toContain('amount due not available.');
    act(() => useCreditCardStore.getState().updateStatement('card-b', { totalDue: 500 }));
    expect(container.textContent).toContain('₹3,500');
    expect(container.textContent).not.toContain('Partial');
    expect(screen.getByRole('tooltip').textContent).not.toContain('amount due not available.');
  });
});
