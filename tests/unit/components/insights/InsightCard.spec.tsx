import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { InsightCard } from '@/components/insights/InsightCard';
import type { EvidenceFinding } from '@/lib/insights/evidence';
import type { Insight } from '@/lib/insights/types';

const insight: Insight = {
  id: 'insight-1', type: 'category_trend', title: 'Other spending',
  description: 'Other has the largest recorded share.', severity: 'info',
  category: 'other', evidenceIds: ['category-other'],
};

const finding: EvidenceFinding = {
  id: 'category-other', family: 'category', scope: 'all',
  start: '2025-10-11', end: '2026-01-02', label: 'Other spending',
  category: 'other',
  facts: ['All-positive-category denominator: 1000.00', 'Internal model-facing wording'],
  display: {
    measures: [
      { label: 'Category spending', value: 433, unit: 'currency' },
      { label: 'Positive category total', value: 1000, unit: 'currency' },
      { label: 'Share', value: 43.3, unit: 'percent' },
    ],
    context: 'Category spending is after assigned refunds.',
  },
};

const inr = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
afterEach(cleanup);

describe('InsightCard evidence presentation', () => {
  it('shows calculated figures, source and dates without dumping model-facing facts', () => {
    const { container } = render(<InsightCard insight={insight} index={0} evidence={[finding]}
      currency={inr} />);
    const control = screen.getByText('Explore');
    expect(control.tagName).toBe('SUMMARY');
    expect((container.querySelector('details') as HTMLDetailsElement).open).toBe(false);
    fireEvent.click(control);
    expect((container.querySelector('details') as HTMLDetailsElement).open).toBe(true);
    expect(screen.getByText('All recorded transactions')).toBeTruthy();
    expect(screen.getByText('11 Oct 2025 – 2 Jan 2026')).toBeTruthy();
    expect(screen.getByText('43.3%')).toBeTruthy();
    expect(screen.getByText('₹433')).toBeTruthy();
    expect(screen.getByText('₹1,000')).toBeTruthy();
    expect(screen.getByText('Category spending')).toBeTruthy();
    expect(screen.getByText('Positive category total')).toBeTruthy();
    expect(screen.queryByText('Internal model-facing wording')).toBeNull();
    expect(screen.queryByText('All-positive-category denominator: 1000.00')).toBeNull();
    fireEvent.click(control);
    expect(container.querySelector('details')?.open).toBe(false);
  });

  it('distinguishes a single card purchase from an overall budget and skips legacy evidence', () => {
    const card: EvidenceFinding = {
      id: 'purchase-1', family: 'purchase', scope: 'credit_card', label: 'Individual recorded purchase 1',
      start: '2026-02-02', end: '2026-02-02', facts: ['Internal purchase details'],
      display: { measures: [{ label: 'Purchase amount', value: 110.5, unit: 'currency' }] },
    };
    const budget: EvidenceFinding = {
      id: 'budget-overall', family: 'budget', scope: 'overall_budget', label: 'Saved overall budget',
      start: '2026-01-01', end: '2026-02-28', facts: ['Internal budget details'],
      display: { measures: [
        { label: 'Remaining', value: -10.5, unit: 'currency' },
        { label: 'Budgeted months', value: 1, unit: 'count' },
        { label: 'Card contribution', value: 0, unit: 'currency' },
      ], context: 'The purchase month has no saved budget.' },
    };
    render(<InsightCard insight={{ ...insight, type: 'anomaly', category: undefined,
      evidenceIds: [card.id, finding.id, budget.id] }} index={0} currency={inr}
      evidence={[card, { ...finding, display: undefined }, budget]} />);
    fireEvent.click(screen.getByText('Explore'));
    expect(screen.getAllByRole('heading', { level: 5 }).map(h => h.textContent)).toEqual([card.label, budget.label]);
    for (const value of ['2 Feb 2026', '1 Jan 2026 – 28 Feb 2026', 'Card transactions',
      'Overall budget · all accounts', '₹110.50', '-₹10.50', '1', '₹0', 'The purchase month has no saved budget.']) {
      expect(screen.getByText(value)).toBeTruthy();
    }
    expect(screen.queryByText(/Internal/)).toBeNull();
  });

  it('shows a registered category and omits an unknown one', () => {
    const view = render(<InsightCard insight={insight} index={0} currency={inr} />);
    expect(screen.getByText('Other')).toBeTruthy();
    view.rerender(<InsightCard insight={{ ...insight, category: 'unknown-category' }} index={0} currency={inr} />);
    expect(screen.queryByText('Other')).toBeNull();
    expect(screen.queryByText('unknown-category')).toBeNull();
    expect(screen.queryByText('Explore')).toBeNull();
  });

  it('does not offer an empty disclosure for legacy evidence without display figures', () => {
    render(<InsightCard insight={insight} index={0}
      evidence={[{ ...finding, display: undefined }]}
      currency={inr} />);
    expect(screen.queryByText('Explore')).toBeNull();
  });
});
