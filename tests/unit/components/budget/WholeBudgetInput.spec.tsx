import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { WholeBudgetInput } from '@/components/budget/WholeBudgetInput';
import { BudgetPlanView } from '@/components/budget/BudgetPlanView';
afterEach(cleanup);

describe('whole budget input', () => {
  function setup() {
    function Form() {
      const [value, setValue] = useState<number | string>(100);
      return <WholeBudgetInput aria-label="Amount" value={value} onValueChange={setValue} />;
    }
    render(<Form />);
    return screen.getByLabelText<HTMLInputElement>('Amount');
  }
  it.each(['100.5', '1e3', '-1', '1,000', '9007199254740992'])('keeps %s visible for correction without converting it', value => {
    const input = setup();
    fireEvent.change(input, { target: { value } });
    expect(input.value).toBe(value);
  });
  it('allows whole amounts and clearing', () => {
    const input = setup();
    expect(input.inputMode).toBe('numeric');
    fireEvent.change(input, { target: { value: '1250' } });
    expect(input.value).toBe('1250');
    fireEvent.change(input, { target: { value: '' } });
    expect(input.value).toBe('');
  });
  it('leaves navigation, paste and clipboard shortcuts to the browser', () => {
    const input = setup();
    expect(fireEvent.keyDown(input, { key: 'Backspace' })).toBe(true);
    expect(fireEvent.keyDown(input, { key: 'a', ctrlKey: true })).toBe(true);
    expect(fireEvent.paste(input, { clipboardData: { getData: () => '1250' } })).toBe(true);
  });
  it('rounds an applied suggestion and blocks saving an unchanged legacy fractional allocation', () => {
    const change = vi.fn();
    render(<BudgetPlanView month="2026-04" income={100} allocations={{ groceries: 33.33 }} visibleCategoryIds={['groceries']}
      hiddenCategoryIds={[]} currency={{ code: 'INR', symbol: '₹', name: 'Indian Rupee' }} transactions={[]}
      isDirty suggestion={{ amount: 125.6, basis: 'saved-budgets', months: ['2026-03'] }}
      onIncomeChange={change} onAllocationChange={vi.fn()} onRemoveCategory={vi.fn()} onAddCategory={vi.fn()}
      onAutoFill={vi.fn()} onApplyTemplate={vi.fn()} onReset={vi.fn()} onSave={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Use suggested/ }));
    expect(change).toHaveBeenCalledWith(126);
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>('Budget for Groceries').value).toBe('33.33');
    const categoryInput = screen.getByLabelText('Budget for Groceries');
    const error = document.getElementById(categoryInput.getAttribute('aria-describedby')!);
    expect(error?.textContent).toBe('Use whole numbers only.');
    expect(categoryInput.parentElement?.contains(error)).toBe(false);
    expect(error?.closest('[data-slot="budget-category-controls"]')).toBe(categoryInput.closest('[data-slot="budget-category-controls"]'));
    expect(error?.className).toContain('col-start-2');
    expect(error?.className).toContain('text-center');
  });

  it('puts the centered total error in the input column, not the suggestion column', () => {
    render(<BudgetPlanView month="2026-04" income={53466.08} allocations={{}} visibleCategoryIds={[]}
      hiddenCategoryIds={[]} currency={{ code: 'INR', symbol: '₹', name: 'Indian Rupee' }} transactions={[]}
      isDirty suggestion={{ amount: 53466.08, basis: 'saved-budgets', months: ['2026-03'] }}
      onIncomeChange={vi.fn()} onAllocationChange={vi.fn()} onRemoveCategory={vi.fn()} onAddCategory={vi.fn()}
      onAutoFill={vi.fn()} onApplyTemplate={vi.fn()} onReset={vi.fn()} onSave={vi.fn()} />);
    const input = screen.getByLabelText('Total Budget');
    const error = screen.getByRole('alert');
    expect(input.getAttribute('aria-describedby')).toBe(error.id);
    expect(input.parentElement?.contains(error)).toBe(false);
    expect(error.className).toContain('col-start-1');
    expect(error.className).toContain('row-start-2');
    expect(error.className).toContain('text-center');
    expect(input.parentElement?.className).toContain('min-h-11');
    expect(screen.getByText('Total Budget', { selector: 'label' }).className).toContain('min-h-11');
    expect(screen.getByRole('button', { name: /Use suggested/ }).className).toContain('sm:col-start-2');
    expect(error.textContent).toBe('Use whole numbers only.');
  });
});
