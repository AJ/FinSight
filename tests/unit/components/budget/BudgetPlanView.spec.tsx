import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BudgetPlanView } from '@/components/budget/BudgetPlanView';
import type { BudgetSuggestion } from '@/lib/budget/suggestion';
import { makeTransaction } from '@tests/unit/factories';

afterEach(cleanup);

function setup(amount: number, suggestion: BudgetSuggestion | null) {
  const onIncomeChange = vi.fn();
  render(<BudgetPlanView month="2026-04" income={amount} allocations={{}} visibleCategoryIds={[]}
    hiddenCategoryIds={[]} currency={{ code: 'INR', symbol: '₹', name: 'Indian Rupee' }} transactions={[]}
    isDirty={false} suggestion={suggestion} onIncomeChange={onIncomeChange}
    onAllocationChange={vi.fn()} onRemoveCategory={vi.fn()} onAddCategory={vi.fn()}
    onAutoFill={vi.fn()} onApplyTemplate={vi.fn()} onReset={vi.fn()} onSave={vi.fn()} />);
  return onIncomeChange;
}

describe('budget suggestion controls', () => {
  it('explains blocked history without disabling manual editing, saving or templates', () => {
    const onIncomeChange = vi.fn();
    render(<BudgetPlanView month="2026-04" income={1000} allocations={{ groceries: 500 }}
      visibleCategoryIds={['groceries']} hiddenCategoryIds={[]}
      currency={{ code: 'INR', symbol: '₹', name: 'Indian Rupee' }}
      transactions={[makeTransaction({ date: '2026-03-15', localCurrency: 'USD' })]}
      isDirty={true} suggestion={null} onIncomeChange={onIncomeChange}
      onAllocationChange={vi.fn()} onRemoveCategory={vi.fn()} onAddCategory={vi.fn()}
      onAutoFill={vi.fn()} onApplyTemplate={vi.fn()} onReset={vi.fn()} onSave={vi.fn()} />);
    const autoFill = screen.getByRole('button', {
      name: 'Auto-fill',
      description: /recorded activity is in USD, but your budget is in INR\. No conversion applied\./,
    });
    expect(autoFill.hasAttribute('disabled')).toBe(true);
    expect((screen.getByRole('button', { name: 'Template' }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(screen.getByLabelText('Total Budget'), { target: { value: '1200' } });
    expect(onIncomeChange).toHaveBeenCalledWith(1200);
  });
  it('shows the basis but changes the draft only when explicitly applied', () => {
    const change = setup(125, { amount: 180, basis: 'saved-budgets', months: ['2026-01', '2026-03'] });
    expect((screen.getByLabelText('Total Budget') as HTMLInputElement).value).toBe('125');
    expect(change).not.toHaveBeenCalled();
    expect(screen.getByText(/Average of saved budgets in 2 months: Jan 2026, Mar 2026/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Use suggested/ }));
    expect(change).toHaveBeenCalledWith(180);
  });

  it('does not let templates silently use an unapplied suggestion', () => {
    setup(0, { amount: 180, basis: 'recorded-budget-activity', months: ['2026-03'] });
    expect((screen.getByRole('button', { name: 'Template' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText('Total Budget') as HTMLInputElement).value).toBe('');
  });

  it('offers one whole unit at the rounding boundary', () => {
    const change = setup(0, { amount: 0.5, basis: 'recorded-budget-activity', months: ['2026-03'] });
    fireEvent.click(screen.getByRole('button', { name: /Use suggested/ }));
    expect(change).toHaveBeenCalledWith(1);
  });

  it.each([-10, 0, 0.4])('asks for manual entry when %s cannot suggest a positive whole budget', amount => {
    setup(0, { amount, basis: 'recorded-budget-activity', months: ['2026-03'] });
    expect(screen.queryByRole('button', { name: /Use suggested/ })).toBeNull();
    expect(screen.getByText(/Enter a positive budget/)).toBeTruthy();
  });
});
