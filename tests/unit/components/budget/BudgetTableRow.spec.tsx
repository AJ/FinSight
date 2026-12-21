import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { BudgetTableRow } from '@/components/budget/BudgetTableRow';
import { computeBudgetProgress } from '@/lib/budget/progressCalculation';
import { computeSparklineData } from '@/lib/budget/sparklineData';
import { buildHighlights } from '@/lib/budget/highlights';
import { makeCategory, makeTransaction } from '@tests/unit/factories';

afterEach(cleanup);

describe('BudgetTableRow signed spending history', () => {
  it('shows a net refund with its minus sign and no-budget status', () => {
    const { getByText, container } = render(<BudgetTableRow
      progress={{ categoryId: 'groceries', budgeted: 0, spent: -100, remaining: 100, percentUsed: 0, status: 'not-set' }}
      currency={{ code: 'INR', symbol: '₹', name: 'Indian Rupee' }}
      sparkline={[]} />);
    expect(getByText('-₹100')).toBeTruthy();
    expect(getByText('No budget')).toBeTruthy();
    expect(container.textContent).not.toContain('On Track');
  });

  it('keeps the warning row, chart and highlight below an actual ₹1,000 budget', () => {
    const transactions = [makeTransaction({
      category: makeCategory('groceries'),
      date: '2026-04-10',
      amount: 996,
      type: 'debit',
      transactionSubType: 'purchase',
    })];
    const { progress: [progress], history } = computeBudgetProgress(
      { allocations: [{ categoryId: 'groceries', amount: 1000 }] },
      transactions,
      '2026-04', { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
    );
    const currency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
    const { container, getByText } = render(<BudgetTableRow
      progress={progress} currency={currency} sparkline={computeSparklineData(history, "groceries", 5, new Date(2026,3,1))} />);

    expect(progress.remaining).toBe(4);
    expect(getByText('Warning')).toBeTruthy();
    expect(container.querySelector('polyline')?.getAttribute('stroke')).toBe('#eab308');
    expect(buildHighlights([progress], currency)[0].text).not.toContain('exceeded budget');
  });

  it('renders refunds below the actual zero line without drawing outside the sparkline', () => {
    const category = makeCategory('groceries');
    const transactions = [
      makeTransaction({ category, date: '2026-02-10', amount: 100 }),
      makeTransaction({ category, date: '2026-03-10', amount: 100, type: 'credit', transactionSubType: 'refund' }),
    ];
    const { history } = computeBudgetProgress(null, transactions, '2026-04', { code: 'INR', symbol: '₹', name: 'Indian Rupee' });
    const { container } = render(<BudgetTableRow
      progress={{ categoryId: 'groceries', budgeted: 200, spent: 0, remaining: 200, percentUsed: 0, status: 'on-track' }}
      currency={{ code: 'INR', symbol: '₹', name: 'Indian Rupee' }} sparkline={computeSparklineData(history, "groceries", 5, new Date(2026,3,1))} />);
    const svg = container.querySelector('svg[viewBox="0 0 100 28"]')!;
    expect(svg.querySelector('line')!.getAttribute('y1')).toBe('14');
    expect(svg.querySelector('line')!.getAttribute('y2')).toBe('14');
    const ys = Array.from(svg.querySelectorAll('circle')).map(dot => Number(dot.getAttribute('cy')));
    expect(ys).toEqual([14, 14, 6, 22, 14]);
    expect(svg.querySelector('polyline')!.getAttribute('points')).toContain('72.5,22');
  });
});
