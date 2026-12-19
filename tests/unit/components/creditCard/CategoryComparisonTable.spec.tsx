import { aggregateByCategory } from '@/components/creditCard/periodComparison';
import { makeCategory, makeTransaction } from '@tests/unit/factories';
import { SourceType } from '@/types';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { CategoryComparisonTable } from '@/components/creditCard/CategoryComparisonTable';
import { TooltipProvider } from '@/components/ui/tooltip';

afterEach(cleanup);
const currency = { code: 'USD', symbol: '$', name: 'US Dollar' };
function period(entries: Record<string, number>) {
  return aggregateByCategory(Object.entries(entries).map(([category, amount]) =>
    makeTransaction({ amount: Math.abs(amount), currency, localCurrency: currency.code, category: makeCategory(category),
      sourceType: SourceType.CreditCard, type: amount < 0 ? 'credit' : 'debit',
      transactionSubType: category === 'cashback' ? 'rewards' : amount < 0 ? 'refund' : 'purchase' })), currency);
}
const current = period({ groceries: 100, shopping: 70, cashback: -10 });
const previous = period({ groceries: 10, shopping: 220, cashback: -20 });
const renderTable = () => render(<TooltipProvider><CategoryComparisonTable current={current} previous={previous} currency={currency} /></TooltipProvider>);
const categoryOrder = () => Array.from(screen.getByRole('table').querySelectorAll('tbody th')).map(cell => cell.textContent);

describe('Category comparison columns and sorting', () => {
  it('labels each numeric column and sorts current spending descending by default', () => {
    renderTable();
    expect(screen.getAllByRole('columnheader').map(header => header.textContent)).toEqual(['Category', 'Previous', 'Current', 'Change $', 'Change %']);
    expect(screen.getByRole('columnheader', { name: 'Current' }).getAttribute('aria-sort')).toBe('descending');
    expect(categoryOrder()).toEqual(['Groceries', 'Shopping']);
    const groceries = screen.getByRole('rowheader', { name: 'Groceries' }).parentElement!;
    expect(within(groceries).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['$10', '$100', '+$90', '+900.0%']);
  });
  it('toggles numeric and name sorting without sorting cashback into categories', () => {
    renderTable();
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    expect(categoryOrder()).toEqual(['Shopping', 'Groceries']);
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    expect(categoryOrder()).toEqual(['Groceries', 'Shopping']);
    fireEvent.click(screen.getByRole('button', { name: 'Category' }));
    expect(categoryOrder()).toEqual(['Groceries', 'Shopping']);
    expect(screen.getByRole('rowheader', { name: 'Cashback deduction' }).closest('tfoot')).toBeTruthy();
  });
  it('sorts negative-baseline percentages numerically and keeps zero baselines last in both directions', () => {
    render(<TooltipProvider><CategoryComparisonTable currency={currency}
      current={period({ groceries: 100, shopping: 50, dining: -20, cashback: -10 })}
      previous={period({ groceries: 50, shopping: 0, dining: -40, cashback: -20 })} /></TooltipProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Change %' }));
    expect(categoryOrder()).toEqual(['Groceries', 'Dining', 'Shopping']);
    fireEvent.click(screen.getByRole('button', { name: 'Change %' }));
    expect(categoryOrder()).toEqual(['Dining', 'Groceries', 'Shopping']);
    expect(within(screen.getByRole('rowheader', { name: 'Shopping' }).parentElement!).getByText('N/A')).toBeTruthy();
    expect(within(screen.getByRole('rowheader', { name: 'Dining' }).parentElement!).getByText('+50.0%')).toBeTruthy();
    expect(within(screen.getByRole('rowheader', { name: 'Cashback deduction' }).parentElement!).getByText('+50.0%')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Percentage change unavailable' })).toBeTruthy();
  });
  it('does not call zero or negative current amounts new spending', () => {
    render(<TooltipProvider><CategoryComparisonTable currency={currency}
      current={period({ groceries: 0, shopping: -20 })}
      previous={period({ groceries: 0, shopping: 0 })} /></TooltipProvider>);
    expect(screen.queryByText('New spending')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Percentage change unavailable' })).toHaveLength(2);
  });
});
