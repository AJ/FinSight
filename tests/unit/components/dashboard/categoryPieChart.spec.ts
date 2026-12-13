import { describe, it, expect } from 'vitest';
import {
  aggregateSpendByCategory,
  buildPieChartData,
  reorderForContrast,
  type CategoryLike,
} from '@/components/dashboard/categoryPieChartData';
import { makeTransaction, makeCategory } from '@tests/unit/factories';

describe('aggregateSpendByCategory', () => {
  it('groups amounts by category id', () => {
    const txns = [
      makeTransaction({ amount: 100, type: 'debit', category: makeCategory('food', true) }),
      makeTransaction({ amount: 200, type: 'debit', category: makeCategory('food', true) }),
      makeTransaction({ amount: 150, type: 'debit', category: makeCategory('transport', true) }),
    ];

    const result = aggregateSpendByCategory(txns);
    expect(result.food).toBe(300);
    expect(result.transport).toBe(150);
  });

  it('uses absolute values for amounts', () => {
    const txns = [
      makeTransaction({ amount: -100, type: 'debit', category: makeCategory('food', true) }),
    ];

    expect(aggregateSpendByCategory(txns).food).toBe(100);
  });

  it('groups purchases with a missing category or category ID under uncategorized', () => {
    const noCategory = makeTransaction({ amount: 50, transactionSubType: 'purchase' });
    const noId = makeTransaction({ amount: 30, transactionSubType: 'purchase' });
    // Simulate incomplete records after construction because the factory supplies a default category.
    Object.defineProperty(noCategory, 'category', { value: null });
    Object.defineProperty(noId.category, 'id', { value: undefined });

    expect(aggregateSpendByCategory([noCategory, noId])).toEqual({ uncategorized: 80 });
  });

  it('keeps uncategorized purchases separate from the real Other category', () => {
    const missing = makeTransaction({ amount: 50, transactionSubType: 'purchase' });
    Object.defineProperty(missing, 'category', { value: null });
    const other = makeTransaction({ amount: 30, transactionSubType: 'purchase', category: makeCategory('other') });

    expect(aggregateSpendByCategory([other, missing])).toEqual({ other: 30, uncategorized: 50 });
  });

  it('excludes transactions without proper routing from spending', () => {
    const txns = [
      makeTransaction({ amount: 50, type: 'debit', transactionSubType: 'self_transfer', category: makeCategory('transfer', false) }),
      makeTransaction({ amount: 30, type: 'debit', transactionSubType: 'self_transfer', category: makeCategory('transfer', false) }),
    ];

    const result = aggregateSpendByCategory(txns);
    expect(result).toEqual({});
  });

  it('returns empty for empty input', () => {
    expect(aggregateSpendByCategory([])).toEqual({});
  });

  it('only includes expense categories in spending aggregation', () => {
    const txns = [
      makeTransaction({ amount: 100, type: 'debit', category: makeCategory('food', true) }),
      makeTransaction({ amount: 5000, type: 'credit', category: makeCategory('salary', false) }),
      makeTransaction({ amount: 200, type: 'debit', transactionSubType: 'self_transfer', category: makeCategory('transfer', false) }),
      makeTransaction({ amount: 150, type: 'debit', category: makeCategory('transport', true) }),
    ];

    const result = aggregateSpendByCategory(txns);
    expect(result.food).toBe(100);
    expect(result.transport).toBe(150);
    expect(result.salary).toBeUndefined();
    expect(result.transfer).toBeUndefined();
  });

  it('excludes categories that are not expense-routed', () => {
    const txns = [
      makeTransaction({ amount: 100, type: 'debit', transactionSubType: 'self_transfer', category: makeCategory('transfer', false) }),
    ];

    const result = aggregateSpendByCategory(txns);
    expect(result.transfer).toBeUndefined();
  });
});

describe('buildPieChartData', () => {
  const lookup = (id: string): CategoryLike => ({
    id,
    name: id.charAt(0).toUpperCase() + id.slice(1),
    color: id === 'food' ? '#ff0000' : '#0000ff',
  });

  it('builds chart data with labels, data, and colors', () => {
    const byCategory = { food: 300, transport: 200, entertainment: 100 };

    const result = buildPieChartData(byCategory, lookup);
    expect(result.labels).toHaveLength(3);
    expect(result.data).toEqual([300, 200, 100]);
    expect(result.colors).toEqual(['#ff0000', '#0000ff', '#0000ff']);
  });

  it('includes percentage in labels', () => {
    const byCategory = { food: 75, transport: 25 };

    const result = buildPieChartData(byCategory, lookup);
    expect(result.labels[0]).toBe('Food (75.0%)');
    expect(result.labels[1]).toBe('Transport (25.0%)');
  });

  it('slices to maxSlices and buckets the rest into an "Other categories" tail', () => {
    const byCategory: Record<string, number> = {};
    for (let i = 0; i < 15; i++) {
      byCategory[`cat${i}`] = 15 - i;
    }

    const result = buildPieChartData(byCategory, lookup, 5);
    // 5 named slices + 1 tail bucket for the remaining 10 categories.
    expect(result.labels).toHaveLength(6);
    expect(result.data).toHaveLength(6);
    expect(result.labels.some((l) => l.startsWith('Other categories'))).toBe(true);
  });

  it('computes percentages against total spending, not just the displayed slices', () => {
    // 5 categories, cap at 3 → top 3 (a, b, c) + a tail (d + e). grandTotal = 100.
    const byCategory = { a: 50, b: 30, c: 10, d: 5, e: 5 };

    const result = buildPieChartData(byCategory, lookup, 3);

    // 'a' is 50% of TOTAL spending. The old code divided by the top-3 sum (90) and
    // reported 55.6%, inflating every slice. The tail carries the remaining 10%.
    expect(result.labels).toContain('A (50.0%)');
    expect(result.labels).toContain('B (30.0%)');
    expect(result.labels).toContain('C (10.0%)');
    expect(result.labels).toContain('Other categories (10.0%)');
  });

  it('returns empty for empty input', () => {
    const result = buildPieChartData({}, lookup);
    expect(result.labels).toEqual([]);
    expect(result.data).toEqual([]);
    expect(result.colors).toEqual([]);
  });

  it('uses fallback name and color when lookup returns minimal info', () => {
    const minimalLookup = (id: string): CategoryLike => ({ id });
    const byCategory = { unknown_cat: 100 };

    const result = buildPieChartData(byCategory, minimalLookup);
    expect(result.labels[0]).toContain('unknown_cat');
    expect(result.colors[0]).toBe('#6b7280');
  });

  it('drops zero and negative categories — a pie cannot draw a non-positive slice', () => {
    // After netting refunds against purchases, a category can net to 0 (refunds met purchases
    // exactly) or negative (refunds beat purchases). Neither can occupy a positive angle, so both
    // are excluded; the pie collapses to empty rather than rendering a misleading 0.0% slice.
    const byCategory = { food: 0, transport: -50, dining: 80 };

    const result = buildPieChartData(byCategory, lookup);
    expect(result.labels).toHaveLength(1);
    expect(result.labels[0]).toContain('Dining');
    expect(result.data[0]).toBe(80);
  });
});

describe('reorderForContrast', () => {
  it('returns items as-is for 2 or fewer', () => {
    const items = [{ color: '#ff0000' }, { color: '#0000ff' }];
    expect(reorderForContrast(items)).toEqual(items);
  });

  it('spaces similar colors apart', () => {
    const items = [
      { color: '#ff0000' }, // red
      { color: '#ff1111' }, // near-red
      { color: '#0000ff' }, // blue
    ];

    const result = reorderForContrast(items);
    expect(result[0].color).toBe('#ff0000');
    expect(result[1].color).toBe('#0000ff');
    expect(result[2].color).toBe('#ff1111');
  });

  it('handles all same colors', () => {
    const items = [
      { color: '#aaaaaa' },
      { color: '#aaaaaa' },
      { color: '#aaaaaa' },
    ];

    const result = reorderForContrast(items);
    expect(result).toHaveLength(3);
  });
});
