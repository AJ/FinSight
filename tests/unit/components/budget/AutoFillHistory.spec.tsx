import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BudgetPlanView } from '@/components/budget/BudgetPlanView';
import { makeCategory, makeTransaction } from '@tests/unit/factories';
import type { Transaction } from '@/types';

afterEach(cleanup);
const spend = (date: string) => makeTransaction({ date, category: makeCategory('groceries'), transactionSubType: 'purchase' });
function props(transactions: Transaction[], month = '2025-10') {
  return { month, transactions, income: 1000, allocations: { groceries: 500 }, visibleCategoryIds: ['groceries'],
    hiddenCategoryIds: [], currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
    isDirty: true, suggestion: null, onIncomeChange: vi.fn(),
    onAllocationChange: vi.fn(), onRemoveCategory: vi.fn(), onAddCategory: vi.fn(),
    onAutoFill: vi.fn(), onApplyTemplate: vi.fn(), onReset: vi.fn(), onSave: vi.fn() };
}
const autoFill = () => screen.getByRole('button', { name: 'Auto-fill' }) as HTMLButtonElement;
const history = () => document.getElementById('auto-fill-history') as HTMLSpanElement;

describe('Auto-fill history tooltip and availability', () => {
  it('shows history on button focus and applies one preceding-month record only on click', async () => {
    const input = props([spend('2025-09-15')]);
    render(<BudgetPlanView {...input} />);
    expect(autoFill().disabled).toBe(false);
    expect(autoFill().getAttribute('aria-describedby')).toBe('auto-fill-history');
    expect(history().textContent).toContain('1 budget activity record from Sep 2025');
    expect(history().textContent).toContain('Jul 2025–Sep 2025');
    expect(history().textContent).toContain('missing months are not treated as zero');
    expect(history().className).toContain('sr-only');
    expect(screen.queryByRole('status')).toBeNull();
    expect(input.onAutoFill).not.toHaveBeenCalled();
    fireEvent.focus(autoFill());
    expect((await screen.findByRole('tooltip')).textContent).toContain('1 budget activity record from Sep 2025');
    fireEvent.click(autoFill());
    expect(input.onAutoFill).toHaveBeenCalledOnce();
  });

  it('opens the no-history tooltip on keyboard focus of the disabled control', async () => {
    render(<BudgetPlanView {...props([spend('2025-10-10'), spend('2024-01-10')])} />);
    expect(autoFill().disabled).toBe(true);
    expect(history().textContent).toContain('no recorded budget activity in Jul 2025–Sep 2025');
    const trigger = screen.getByLabelText('Why Auto-fill is unavailable');
    expect(trigger.getAttribute('tabindex')).toBe('0');
    expect(trigger.getAttribute('aria-describedby')).toBe('auto-fill-history');
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.focus(trigger);
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip.textContent).toContain('no recorded budget activity in Jul 2025–Sep 2025');
    expect(tooltip.className).toContain('text-warning');
    expect((screen.getByRole('button', { name: 'Template' }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('distinguishes refund-only history from absent records', () => {
    const refund = makeTransaction({ date: '2025-09-15', category: makeCategory('groceries'), type: 'credit', transactionSubType: 'refund' });
    render(<BudgetPlanView {...props([refund])} />);
    expect(autoFill().disabled).toBe(true);
    expect(history().textContent).toContain('no positive budget activity after refunds');
    expect(history().textContent).not.toContain('no recorded budget activity');
  });

  it('updates the basis on month change without allocating or changing the total automatically', () => {
    const input = props([spend('2025-09-15')]);
    const view = render(<BudgetPlanView {...input} />);
    expect(autoFill().disabled).toBe(false);
    view.rerender(<BudgetPlanView {...input} month="2026-01" />);
    expect(autoFill().disabled).toBe(true);
    expect(history().textContent).toContain('Oct 2025–Dec 2025');
    expect(input.onAutoFill).not.toHaveBeenCalled();
    expect(input.onIncomeChange).not.toHaveBeenCalled();
    expect(input.onAllocationChange).not.toHaveBeenCalled();
    expect((screen.getByLabelText('Total Budget') as HTMLInputElement).value).toBe('1000');
  });

  it('explains a missing total alongside usable history', () => {
    render(<BudgetPlanView {...props([spend('2025-09-15')])} income={0} />);
    expect(autoFill().disabled).toBe(true);
    expect(history().textContent).toContain('Enter a valid positive total budget');
    expect(history().textContent).toContain('Sep 2025');
  });

  it('discloses excluded currencies without losing usable history', () => {
    const input = props([spend('2025-07-10'), spend('2025-08-10'), spend('2025-09-10')]);
    const view = render(<BudgetPlanView {...input} />);
    expect(history().textContent).toContain('Jul 2025–Sep 2025');
    view.rerender(<BudgetPlanView {...input} transactions={[...input.transactions,
      makeTransaction({ date: '2025-09-15', localCurrency: 'USD', transactionSubType: 'purchase' })]} />);
    expect(history().textContent).toContain('USD');
    expect(history().textContent).toContain('3 budget activity records');
    expect(autoFill().disabled).toBe(false);
  });

  it('uses a larger heading and allows the empty-state explanation to use available width', () => {
    render(<BudgetPlanView {...props([])} allocations={{}} visibleCategoryIds={[]} />);
    expect(screen.getByRole('heading', { name: 'Category Allocations' }).className).toContain('text-lg');
    const explanation = screen.getByText('Choose a template or add categories manually.');
    expect(explanation.className).not.toMatch(/max-w-/);
    expect(history().className).toContain('sr-only');
  });
});
