import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { FinancialHealthCard } from '@/components/dashboard/FinancialHealthCard';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { makeCategory, makeTransaction } from '@tests/unit/factories';

const initialState = useTransactionStore.getState();
afterEach(() => {
  cleanup();
  useTransactionStore.setState(initialState, true);
});

it.each([
  [995, '-1% vs prev'],
  [996, 'No change vs prev month'],
  [1000, 'No change vs prev month'],
  [1004, 'No change vs prev month'],
  [1005, '+1% vs prev'],
] as const)('rounds the displayed trend from 1000 to %i consistently', (amount, expected) => {
  const receipt = (date: string, value: number) => makeTransaction({
    date, amount: value, type: 'credit', transactionSubType: 'income', category: makeCategory('income'),
  });
  useTransactionStore.setState({ transactions: [receipt('2025-02-10', 1000), receipt('2025-03-10', amount)] });
  render(<FinancialHealthCard />);
  expect(screen.getByText(expected, { exact: true })).toBeTruthy();
  expect(screen.queryByText(/^[+-]0% vs prev/)).toBeNull();
});
