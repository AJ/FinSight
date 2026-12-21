import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BudgetPlanView } from '@/components/budget/BudgetPlanView';
import { makeCategory, makeTransaction } from '@tests/unit/factories';
import { computeAutoFill } from '@/lib/budget/autoFill';
import { computeTemplateAllocation } from '@/lib/budget/templateApply';
import type { AllocationHistory } from '@/lib/budget/allocationHistory';
import type { TemplateId } from '@/lib/budget/templateApply';

afterEach(cleanup);

// Persistence and navigation run in budgetPlanControls.spec.ts with a real browser.
describe('allocation history supplied to the Plan controls', () => {
  it('reuses the history across edits and refreshes it for changes to records, month or currency', () => {
    const currency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
    const transactions = [makeTransaction({ date: '2025-09-15', amount: 100,
      category: makeCategory('groceries'), transactionSubType: 'purchase' })];
    const onAutoFill = vi.fn((history: AllocationHistory) => computeAutoFill({
      history, localIncome: 1000, baseCurrency: currency,
    }));
    const onApplyTemplate = vi.fn((template: TemplateId, history: AllocationHistory) =>
      computeTemplateAllocation({ history, template, localIncome: 1000, baseCurrency: currency }));
    const props = { currency, transactions, income: 1000, month: '2025-10', suggestion: null,
      allocations: {}, visibleCategoryIds: [], hiddenCategoryIds: ['groceries'], isDirty: true,
      onAutoFill, onApplyTemplate, onSave: vi.fn(), onReset: vi.fn(), onIncomeChange: vi.fn(),
      onAllocationChange: vi.fn(), onRemoveCategory: vi.fn(), onAddCategory: vi.fn() };
    const view = render(<BudgetPlanView {...props} />);
    const fill = () => screen.getByRole('button', { name: 'Auto-fill' });
    expect(screen.getByText('Use Auto-fill, choose a template or add categories manually.')).toBeTruthy();
    fireEvent.click(fill());
    expect(onAutoFill.mock.results[0].value?.allocations).toEqual({ groceries: 1000 });
    const first = onAutoFill.mock.calls[0][0];
    view.rerender(<BudgetPlanView {...props} allocations={{ groceries: 300 }} visibleCategoryIds={['groceries']} />);
    fireEvent.click(fill());
    expect(onAutoFill.mock.calls[1][0]).toBe(first);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Template' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitem', { name: /50\/30\/20/ }));
    expect(onApplyTemplate.mock.calls[0][1]).toBe(first);
    expect(onApplyTemplate.mock.results[0].value?.allocations).toEqual({ groceries: 500 });
    const dining = [makeTransaction({ date: '2025-09-16', amount: 70,
      category: makeCategory('dining'), transactionSubType: 'purchase' })];
    view.rerender(<BudgetPlanView {...props} transactions={dining} />);
    fireEvent.click(fill());
    expect(onAutoFill.mock.results[2].value?.allocations).toEqual({ dining: 1000 });
    view.rerender(<BudgetPlanView {...props} transactions={dining} month="2026-04" />);
    expect(fill().hasAttribute('disabled')).toBe(true);
    view.rerender(<BudgetPlanView {...props} transactions={dining} currency={{ code: 'USD', symbol: '$', name: 'US Dollar' }} />);
    expect(fill().hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('status').textContent?.includes('billed in INR')).toBeTruthy();
    view.rerender(<BudgetPlanView {...props} income={0} />);
    expect(screen.getByText(/Enter a valid total budget to get started/)).toBeTruthy();
    expect(props.onSave).not.toHaveBeenCalled();
  });
});
