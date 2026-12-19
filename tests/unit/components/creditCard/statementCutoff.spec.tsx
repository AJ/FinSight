import { describe, it, expect, afterEach, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { seed, makeStmt, makeBankSummary } from './balanceFixtures';
import { makeTransaction } from '@tests/unit/factories';
import { SourceType, TransactionType, Category } from '@/types';
import { CardFeesAndCharges } from '@/components/creditCard/CardFeesAndCharges';
import { FinancialHealthCard } from '@/components/dashboard/FinancialHealthCard';
import { FinancialHealthScoreCard } from '@/components/creditCard/FinancialHealthScoreCard';


describe('Payment and health statement cutoffs', () => {
  afterEach(() => { seed({}); });
  it('keeps missing fees separate from zero and excludes future, undated and out-of-period bills', () => {
    vi.useFakeTimers({ now: new Date(2026, 9, 28, 12) });
    try {
      const statements = [
        makeStmt({ id: 'past', statementDate: new Date(2026, 9, 28, 6), interestCharged: 12, lateFee: null }),
        makeStmt({ id: 'future', statementDate: new Date(2026, 9, 28, 18), interestCharged: 999 }),
        makeStmt({ id: 'start', statementDate: new Date(2026, 9, 1), interestCharged: null, lateFee: 0 }),
        makeStmt({ id: 'previous', statementDate: new Date(2026, 8, 30), interestCharged: 0, lateFee: 25 }),
        makeStmt({ id: 'undated', statementDate: null, statementPeriod: { start: null, end: null }, interestCharged: 777 }),
      ];
      const figures = (month: number) => <CardFeesAndCharges transactions={[]} statements={statements}
        period={{ start: new Date(2026, month, 1), end: new Date(2026, month + 1, 0, 23, 59, 59, 999) }}
        periodLabel={month === 9 ? 'Oct 2026' : 'Sep 2026'} />;
      const view = render(figures(9));
      fireEvent.click(screen.getByRole('button', { name: 'Statement figures' }));
      const values = (label: string) => within(screen.getByRole('dialog')).getAllByText(label)
        .map(node => node.nextElementSibling?.textContent);
      expect(values('Interest')).toEqual(['Not recorded', '₹12']);
      expect(values('Late fee')).toEqual(['₹0', 'Not recorded']);
      expect(screen.getByText(/1 undated statement/)).toBeTruthy();
      view.rerender(figures(8));
      expect(values('Interest')).toEqual(['₹0']);
      expect(values('Late fee')).toEqual(['₹25']);
      view.unmount();
    } finally { vi.useRealTimers(); }
  });
  it.each([{ name: 'Dashboard', Consumer: FinancialHealthCard }, { name: 'Credit Cards', Consumer: FinancialHealthScoreCard }])
  ('$name health consumer includes same-day debt without changing the score formula', ({ Consumer }) => {
    vi.useFakeTimers({ now: new Date(2026, 9, 28, 12) });
    try {
      seed({ bank: [makeBankSummary({ closingBalanceDate: '2026-10-27', closingBalance: 5000 })], cc: [
        makeStmt({ id: 'past', statementDate: new Date(2026, 9, 28, 6), totalDue: 6000 }),
        makeStmt({ id: 'future', cardLastFour: '5678', statementDate: new Date(2026, 9, 28, 18), totalDue: 9000 }),
      ] });
      useTransactionStore.setState({ transactions: [makeTransaction({ id: 'bank-income', date: '2026-10-01',
        type: TransactionType.Credit, transactionSubType: 'income', amount: 1000,
        category: Category.fromId('income'), sourceType: SourceType.Bank })] });
      const view = render(<Consumer />);
      const metric = screen.getByText('Net Position').parentElement;
      if (!metric) throw new Error('Net Position health metric is missing');
      expect(metric.textContent).toContain('Negative');
      expect(metric.textContent).not.toContain('Strong');
      view.unmount();
    } finally { vi.useRealTimers(); }
  });

});
