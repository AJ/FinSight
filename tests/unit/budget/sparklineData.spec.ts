import { describe, it, expect } from 'vitest';
import { computeSparklineData as points, computeSparklineSVGPoints, getSparklineColor } from '@/lib/budget/sparklineData';
import { makeTransaction, makeCategory } from '@tests/unit/factories';
import '@/lib/categorization/categories';
import { computeBudgetProgress } from '@/lib/budget/progressCalculation';
import { monthlyActivity } from '@/lib/budget/historyMoney';
import { addMonths, subMonths, startOfMonth } from 'date-fns';
import { SourceType, type Transaction } from '@/types';

function computeSparklineData(rows: Transaction[], id: string, count: number, ref: Date) {
  const start = startOfMonth(ref);
  const history = monthlyActivity(rows, subMonths(start, count - 1), addMonths(start, 1),
    {code:'INR', symbol:'₹', name:'Indian Rupee'});
  return points(history, id, count, ref);
}

const groceriesId = 'groceries';
const diningId = 'dining';

describe('computeSparklineData', () => {
  it('matches budget net spending including refund-only and cancelled months, excluding cashback and payments', () => {
    const row = (date: string, amount: number, transactionSubType: string, type: 'credit' | 'debit' = 'debit') =>
      makeTransaction({ date, amount, transactionSubType, type, category: makeCategory(groceriesId), sourceType: SourceType.CreditCard });
    const rows = [row('2026-02-10', 100, 'purchase'), row('2026-02-11', 40, 'refund', 'credit'),
      row('2026-03-10', 80, 'refund', 'credit'), row('2026-04-10', 20, 'purchase'), row('2026-04-11', 20, 'refund', 'credit'),
      row('2026-02-12', 500, 'rewards', 'credit'), row('2026-02-13', 900, 'debt', 'credit')];
    const result = computeSparklineData(rows, groceriesId, 3, new Date(2026, 3, 30));
    expect(result.map(p => p.amount)).toEqual([60, -80, 0]);
    result.forEach(point => expect(point.amount).toBe(computeBudgetProgress(null, rows, point.month,
      { code: 'INR', symbol: '₹', name: 'Indian Rupee' }).progress.find(p => p.categoryId === groceriesId)?.spent));
    expect(computeSparklineData([...rows].reverse(), groceriesId, 3, new Date(2026, 3, 30))).toEqual(result);
  });
  it('returns 5 points by default in chronological order', () => {
    const ref = new Date('2026-04-15');

    const result = computeSparklineData([], groceriesId, 5, ref);

    expect(result).toHaveLength(5);
    const months = result.map(p => p.month);
    expect(months).toEqual(['2025-12', '2026-01', '2026-02', '2026-03', '2026-04']);
  });

  it('aggregates spending per month for category', () => {
    const ref = new Date(2026, 3, 1);
    const transactions = [
      makeTransaction({ category: makeCategory(groceriesId, true), amount: 100, date: new Date('2026-01-10') }),
      makeTransaction({ category: makeCategory(groceriesId, true), amount: 200, date: new Date('2026-01-20') }),
      makeTransaction({ category: makeCategory(groceriesId, true), amount: 300, date: new Date('2026-02-05') }),
    ];

    const result = computeSparklineData(transactions, groceriesId, 5, ref);

    const jan = result.find(p => p.month === '2026-01')!;
    const feb = result.find(p => p.month === '2026-02')!;
    const dec = result.find(p => p.month === '2025-12')!;
    const mar = result.find(p => p.month === '2026-03')!;
    const apr = result.find(p => p.month === '2026-04')!;

    expect(jan.amount).toBe(300);
    expect(feb.amount).toBe(300);
    expect(dec.amount).toBe(0);
    expect(mar.amount).toBe(0);
    expect(apr.amount).toBe(0);
  });

  it('ignores other categories', () => {
    const ref = new Date(2026, 3, 1);
    const transactions = [
      makeTransaction({ category: makeCategory(groceriesId, true), amount: 500, date: new Date('2026-03-10') }),
      makeTransaction({ category: makeCategory(diningId, true), amount: 800, date: new Date('2026-03-10') }),
    ];

    const result = computeSparklineData(transactions, groceriesId, 5, ref);

    const mar = result.find(p => p.month === '2026-03')!;
    expect(mar.amount).toBe(500);
  });

  it('ignores non-expense transactions', () => {
    const ref = new Date(2026, 3, 1);
    const groceriesExpense = makeCategory(groceriesId, true);
    const groceriesIncome = makeCategory(groceriesId, false);

    const transactions = [
      makeTransaction({ category: groceriesExpense, amount: 500, date: new Date('2026-03-10') }),
      makeTransaction({ category: groceriesIncome, amount: 1000, type: 'credit', transactionSubType: 'income', date: new Date('2026-03-10') }),
    ];

    const result = computeSparklineData(transactions, groceriesId, 5, ref);

    const mar = result.find(p => p.month === '2026-03')!;
    // Only the expense transaction should count
    expect(mar.amount).toBe(500);
  });

  it('uses absolute values for amounts', () => {
    const ref = new Date(2026, 3, 1);
    const groceriesExpense = makeCategory(groceriesId, true);

    const transactions = [
      makeTransaction({ category: groceriesExpense, amount: -250, date: new Date('2026-03-10') }),
    ];

    const result = computeSparklineData(transactions, groceriesId, 5, ref);

    const mar = result.find(p => p.month === '2026-03')!;
    expect(mar.amount).toBe(250);
  });

  it('respects custom months parameter', () => {
    const ref = new Date(2026, 3, 1);

    const result = computeSparklineData([], groceriesId, 3, ref);

    expect(result).toHaveLength(3);
    const months = result.map(p => p.month);
    expect(months).toEqual(['2026-02', '2026-03', '2026-04']);
  });

  it('respects custom referenceDate', () => {
    const ref = new Date('2026-01-15');

    const result = computeSparklineData([], groceriesId, 5, ref);

    expect(result).toHaveLength(5);
    const months = result.map(p => p.month);
    expect(months).toEqual(['2025-09', '2025-10', '2025-11', '2025-12', '2026-01']);
  });

  it('returns all amounts zero when no matching transactions', () => {
    const ref = new Date(2026, 3, 1);

    const result = computeSparklineData([], groceriesId, 5, ref);

    expect(result).toHaveLength(5);
    expect(result.every(p => p.amount === 0)).toBe(true);
  });
});

describe('computeSparklineSVGPoints', () => {
  it.each([[100, 0, -100], [-100, -50, 0], [-10, -10, -10], [0, 0, 0]])('keeps signed values within graph bounds: %j', (...amounts) => {
    const data = amounts.map((amount, i) => ({ month: `2026-0${i + 1}`, amount }));
    const { dots, zeroY } = computeSparklineSVGPoints(data);
    dots.forEach(dot => { expect(Number.isFinite(dot.y)).toBe(true); expect(dot.y).toBeGreaterThanOrEqual(6); expect(dot.y).toBeLessThanOrEqual(22); });
    expect(zeroY).toBeGreaterThanOrEqual(6);
    expect(zeroY).toBeLessThanOrEqual(22);
    dots.forEach((dot, i) => {
      if (amounts[i] > 0) expect(dot.y).toBeLessThan(zeroY);
      if (amounts[i] < 0) expect(dot.y).toBeGreaterThan(zeroY);
      if (amounts[i] === 0) expect(dot.y).toBe(zeroY);
    });
  });
  it('returns empty result for single data point', () => {
    const result = computeSparklineSVGPoints([{ month: '2026-01', amount: 100 }]);
    expect(result.polyline).toBe('');
    expect(result.dots).toEqual([]);
  });

  it('returns empty result for empty data', () => {
    const result = computeSparklineSVGPoints([]);
    expect(result.polyline).toBe('');
    expect(result.dots).toEqual([]);
  });

  it('computes coordinates for flat data', () => {
    const data = [
      { month: '2026-01', amount: 100 },
      { month: '2026-02', amount: 100 },
      { month: '2026-03', amount: 100 },
    ];

    const { polyline, dots } = computeSparklineSVGPoints(data, 100, 28, 5, 6, 6);

    expect(dots).toHaveLength(3);
    // All amounts equal, so all dots should share the same y
    const ys = dots.map(d => d.y);
    expect(ys.every(y => y === ys[0])).toBe(true);
    // X values should be evenly spaced
    expect(dots[0].x).toBeCloseTo(5);
    expect(dots[2].x).toBeCloseTo(95);
    // Polyline should contain all dot coordinates
    expect(polyline).toContain(`${dots[0].x},${dots[0].y}`);
  });

  it('computes rising line for increasing data', () => {
    const data = [
      { month: '2026-01', amount: 100 },
      { month: '2026-02', amount: 200 },
      { month: '2026-03', amount: 300 },
    ];

    const { dots } = computeSparklineSVGPoints(data, 100, 28, 5, 6, 6);

    // First point (lowest) should have highest y (SVG y goes down)
    expect(dots[0].y).toBeGreaterThan(dots[1].y);
    expect(dots[1].y).toBeGreaterThan(dots[2].y);
  });

  it('respects custom dimensions and padding', () => {
    const data = [
      { month: '2026-01', amount: 0 },
      { month: '2026-02', amount: 100 },
    ];

    const { dots } = computeSparklineSVGPoints(data, 200, 50, 10, 8, 8);

    expect(dots).toHaveLength(2);
    // First dot at paddingX=10, last at width-paddingX=190
    expect(dots[0].x).toBeCloseTo(10);
    expect(dots[1].x).toBeCloseTo(190);
    expect(dots[0].y).toBeCloseTo(42);
    expect(dots[1].y).toBeCloseTo(8);
  });

  it('handles all-zero amounts without division by zero', () => {
    const data = [
      { month: '2026-01', amount: 0 },
      { month: '2026-02', amount: 0 },
      { month: '2026-03', amount: 0 },
    ];

    const { dots, polyline } = computeSparklineSVGPoints(data);

    expect(dots).toHaveLength(3);
    expect(polyline).not.toBe('');
    // All y values should be equal (bottom of chart)
    const ys = dots.map(d => d.y);
    expect(ys.every(y => y === ys[0])).toBe(true);
  });
});

describe('getSparklineColor', () => {
  it('returns red for the over-budget status', () => {
    expect(getSparklineColor('over-budget')).toBe('#ef4444');
  });

  it('returns yellow for the warning status', () => {
    expect(getSparklineColor('warning')).toBe('#eab308');
  });

  it('returns green for on-track and no-budget statuses', () => {
    expect(getSparklineColor('on-track')).toBe('#22c55e');
    expect(getSparklineColor('not-set')).toBe('#22c55e');
  });
});

it('draws December through leap February without shifting a local month boundary', () => {
  const rows = [makeTransaction({date:new Date(2024,1,29,23,59), amount:90, category:makeCategory(groceriesId)}),
    makeTransaction({date:new Date(2024,2,1), amount:30, category:makeCategory(groceriesId)})];
  expect(computeSparklineData(rows, groceriesId, 3, new Date(2024,1,1))).toEqual([
    {month:'2023-12',amount:0}, {month:'2024-01',amount:0}, {month:'2024-02',amount:90},
  ]);
});
