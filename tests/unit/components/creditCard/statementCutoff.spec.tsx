import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { seed, makeStmt, makeBankSummary } from './balanceFixtures';
import { makeTransaction } from '@tests/unit/factories';
import { SourceType, TransactionType, Category } from '@/types';
import { PaymentBehaviorCard } from '@/components/creditCard/PaymentBehaviorCard';
import { FinancialHealthCard } from '@/components/dashboard/FinancialHealthCard';
import { FinancialHealthScoreCard } from '@/components/creditCard/FinancialHealthScoreCard';


describe('Payment and health statement cutoffs', () => {
  afterEach(() => { seed({}); });
  it('payment history includes past times today without including a future time today', () => {
    vi.useFakeTimers({ now: new Date(2026, 9, 28, 12) });
    try {
      seed({ cc: [makeStmt({ id: 'past', statementDate: new Date(2026, 9, 28, 6) }),
        makeStmt({ id: 'future', cardLastFour: '5678', statementDate: new Date(2026, 9, 28, 18) })] });
      const view = render(<PaymentBehaviorCard />);
      expect(screen.getByText('Statements in period').parentElement?.lastElementChild?.textContent).toBe('1');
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
