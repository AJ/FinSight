import { describe, it, expect } from 'vitest';
import {
  classifyBudgetStatus,
  computeBudgetProgress as track,
  computeSummaryTotals,
  getStatusDisplay,
  computeAllocationSummary,
  type PeriodLike,
} from '@/lib/budget/progressCalculation';
import { makeTransaction, makeCategory } from '@tests/unit/factories';
import type { Transaction } from '@/types';

// Real Transaction builders routed through the role model. The default is a debit purchase
// (→ 'spend'). refund() builds a credit refund (→ 'spendOffset', subtracts from net spend);
// income() builds a credit income (→ 'inflow', excluded from spending). All default to the
// 2026-04 target month so the month filter is satisfied unless overridden.
const INR = {code:'INR', symbol:'₹', name:'Indian Rupee'};
function computeBudgetProgress(period: PeriodLike | null, rows: Transaction[], month: string) {
  return track(period, rows, month, INR).progress;
}
const APR = new Date('2026-04-10');

function spend(overrides: { categoryId?: string; amount?: number; date?: Date } = {}): Transaction {
  return makeTransaction({
    category: makeCategory(overrides.categoryId ?? 'shopping'),
    amount: overrides.amount ?? 100,
    date: overrides.date ?? APR,
    type: 'debit',
    transactionSubType: 'purchase',
  });
}

function refund(overrides: { categoryId?: string; amount?: number; date?: Date } = {}): Transaction {
  return makeTransaction({
    category: makeCategory(overrides.categoryId ?? 'shopping'),
    amount: overrides.amount ?? 100,
    date: overrides.date ?? APR,
    type: 'credit',
    transactionSubType: 'refund',
  });
}

function income(overrides: { categoryId?: string; amount?: number; date?: Date } = {}): Transaction {
  return makeTransaction({
    category: makeCategory(overrides.categoryId ?? 'shopping'),
    amount: overrides.amount ?? 100,
    date: overrides.date ?? APR,
    type: 'credit',
    transactionSubType: 'income',
  });
}

function trackedAmounts(rows: Transaction[], month: string) {
  return Object.fromEntries(computeBudgetProgress(null, rows, month).map(p => [p.categoryId, p.spent]));
}

describe('category spending in Budget Track', () => {
  it('returns empty record for no transactions', () => {
    const result = trackedAmounts([], '2026-04');
    expect(result).toEqual({});
  });

  it('aggregates spend by category for the target month', () => {
    const txns: Transaction[] = [
      spend({ categoryId: 'groceries', amount: 500 }),
      spend({ categoryId: 'groceries', amount: 300 }),
      spend({ categoryId: 'dining', amount: 200 }),
    ];

    const result = trackedAmounts(txns, '2026-04');

    expect(result).toEqual({ groceries: 800, dining: 200 });
  });

  it('ignores non-spend transactions (income is not spending)', () => {
    const txns: Transaction[] = [
      income({ categoryId: 'salary', amount: 50000 }),
      spend({ categoryId: 'groceries', amount: 500 }),
    ];

    const result = trackedAmounts(txns, '2026-04');

    expect(result).toEqual({ groceries: 500 });
  });

  it('ignores transactions from other months', () => {
    const txns: Transaction[] = [
      spend({ categoryId: 'groceries', amount: 500, date: new Date('2026-03-15') }),
      spend({ categoryId: 'groceries', amount: 300 }),
    ];

    const result = trackedAmounts(txns, '2026-04');

    expect(result).toEqual({ groceries: 300 });
  });

  it('subtracts refund offsets from category spending', () => {
    const txns: Transaction[] = [
      spend({ categoryId: 'groceries', amount: 500 }),
      refund({ categoryId: 'groceries', amount: 200 }),
    ];

    const result = trackedAmounts(txns, '2026-04');

    expect(result).toEqual({ groceries: 300 });
  });

  it('nets refunds even when they exceed purchases (negative spent)', () => {
    const txns: Transaction[] = [
      spend({ categoryId: 'groceries', amount: 100 }),
      refund({ categoryId: 'groceries', amount: 250 }),
    ];

    const result = trackedAmounts(txns, '2026-04');

    expect(result).toEqual({ groceries: -150 });
  });

  it('does not count inflow (e.g. income credit) as a refund offset', () => {
    const txns: Transaction[] = [
      income({ categoryId: 'salary', amount: 50000 }),
      spend({ categoryId: 'groceries', amount: 500 }),
    ];

    const result = trackedAmounts(txns, '2026-04');

    expect(result).toEqual({ groceries: 500 });
  });
});

describe('classifyBudgetStatus', () => {
  it('returns "on-track" when under 80%', () => {
    expect(classifyBudgetStatus(10000, 5000)).toBe('on-track');
    expect(classifyBudgetStatus(10000, 7949)).toBe('on-track');
  });

  it('uses the unrounded 80% boundary for warning', () => {
    expect(classifyBudgetStatus(1000, 796)).toBe('on-track');
    expect(classifyBudgetStatus(1000, 800)).toBe('warning');
    expect(classifyBudgetStatus(10000, 9900)).toBe('warning');
  });

  it('keeps 99.6% below budget and distinguishes full use from overspending', () => {
    expect(classifyBudgetStatus(1000, 996)).toBe('warning');
    expect(classifyBudgetStatus(1000, 1000)).toBe('fully-used');
    expect(classifyBudgetStatus(1000, 1001)).toBe('over-budget');
  });

  it('returns "not-set" when budgeted is 0 and there is spending', () => {
    expect(classifyBudgetStatus(0, 500)).toBe('not-set');
    expect(classifyBudgetStatus(0, -100)).toBe('not-set');
  });

  it('returns "on-track" when budgeted is 0 and no spending', () => {
    expect(classifyBudgetStatus(0, 0)).toBe('on-track');
  });
});

describe('computeBudgetProgress', () => {
  it.each([
    [796, 204, 79.6, 'on-track'],
    [800, 200, 80, 'warning'],
    [996, 4, 99.6, 'warning'],
    [1000, 0, 100, 'fully-used'],
    [1001, -1, 100.1, 'over-budget'],
  ] as const)('keeps ₹%i spending and ₹%i remaining consistent with displayed percentage and status', (spent, remaining, percentUsed, status) => {
    const [progress] = computeBudgetProgress(
      { allocations: [{ categoryId: 'groceries', amount: 1000 }] },
      [spend({ categoryId: 'groceries', amount: spent })],
      '2026-04',
    );
    expect(progress).toMatchObject({ spent, remaining, percentUsed, status });
  });

  it('returns empty array for null period and no spending', () => {
    const result = computeBudgetProgress(null, [], '2026-04');
    expect(result).toEqual([]);
  });

  it('returns progress entries for allocated categories with no spending', () => {
    const period: PeriodLike = {
      allocations: [
        { categoryId: 'groceries', amount: 10000 },
        { categoryId: 'dining', amount: 5000 },
      ],
    };

    const result = computeBudgetProgress(period, [], '2026-04');

    expect(result).toHaveLength(2);
    const groceries = result.find(r => r.categoryId === 'groceries')!;
    expect(groceries.budgeted).toBe(10000);
    expect(groceries.spent).toBe(0);
    expect(groceries.remaining).toBe(10000);
    expect(groceries.percentUsed).toBe(0);
    expect(groceries.status).toBe('on-track');
  });

  it('computes spent, remaining, percentUsed for budgeted categories', () => {
    const period: PeriodLike = {
      allocations: [{ categoryId: 'groceries', amount: 10000 }],
    };
    const txns: Transaction[] = [
      spend({ categoryId: 'groceries', amount: 3000 }),
      spend({ categoryId: 'groceries', amount: 2000 }),
    ];

    const result = computeBudgetProgress(period, txns, '2026-04');
    const groceries = result.find(r => r.categoryId === 'groceries')!;

    expect(groceries.spent).toBe(5000);
    expect(groceries.remaining).toBe(5000);
    expect(groceries.percentUsed).toBe(50);
    expect(groceries.status).toBe('on-track');
  });

  it('includes unbudgeted categories from spending', () => {
    const txns: Transaction[] = [
      spend({ categoryId: 'dining', amount: 3000 }),
    ];

    const result = computeBudgetProgress(null, txns, '2026-04');
    const dining = result.find(r => r.categoryId === 'dining')!;

    expect(dining.budgeted).toBe(0);
    expect(dining.spent).toBe(3000);
    expect(dining.remaining).toBe(-3000);
    expect(dining.status).toBe('not-set');
  });

  it('deduplicates categories present in both allocations and spending', () => {
    const period: PeriodLike = {
      allocations: [{ categoryId: 'groceries', amount: 10000 }],
    };
    const txns: Transaction[] = [
      spend({ categoryId: 'groceries', amount: 7000 }),
    ];

    const result = computeBudgetProgress(period, txns, '2026-04');

    expect(result).toHaveLength(1);
    expect(result[0].categoryId).toBe('groceries');
  });

  it('computes negative remaining when over budget', () => {
    const period: PeriodLike = {
      allocations: [{ categoryId: 'groceries', amount: 5000 }],
    };
    const txns: Transaction[] = [
      spend({ categoryId: 'groceries', amount: 8000 }),
    ];

    const result = computeBudgetProgress(period, txns, '2026-04');
    const groceries = result.find(r => r.categoryId === 'groceries')!;

    expect(groceries.remaining).toBe(-3000);
    expect(groceries.percentUsed).toBe(160);
    expect(groceries.status).toBe('over-budget');
  });

  it('handles empty period allocations', () => {
    const period: PeriodLike = { allocations: [] };
    const result = computeBudgetProgress(period, [], '2026-04');
    expect(result).toEqual([]);
  });

  it('handles explicit zero-amount allocation with spending', () => {
    const period: PeriodLike = {
      allocations: [{ categoryId: 'groceries', amount: 0 }],
    };
    const txns: Transaction[] = [
      spend({ categoryId: 'groceries', amount: 500 }),
    ];

    const result = computeBudgetProgress(period, txns, '2026-04');
    const groceries = result.find(r => r.categoryId === 'groceries')!;

    expect(groceries.budgeted).toBe(0);
    expect(groceries.spent).toBe(500);
    expect(groceries.status).toBe('not-set');
  });

  it('handles zero-amount spend transaction', () => {
    const txns: Transaction[] = [
      spend({ categoryId: 'groceries', amount: 0 }),
    ];

    const result = computeBudgetProgress(null, txns, '2026-04');
    const groceries = result.find(r => r.categoryId === 'groceries')!;

    expect(groceries.spent).toBe(0);
  });
});

describe('computeSummaryTotals', () => {
  it('aggregates budgeted, spent, remaining from progress entries', () => {
    const progress = [
      { categoryId: 'a', budgeted: 10000, spent: 5000, remaining: 5000, percentUsed: 50, status: 'on-track' as const },
      { categoryId: 'b', budgeted: 8000, spent: 8000, remaining: 0, percentUsed: 100, status: 'over-budget' as const },
    ];

    const result = computeSummaryTotals(progress, 60000, INR);

    expect(result.budgeted).toBe(18000);
    expect(result.spent).toBe(13000);
    expect(result.remaining).toBe(5000);
    expect(result.income).toBe(60000);
  });

  it('returns zeros for empty progress', () => {
    const result = computeSummaryTotals([], null, INR);
    expect(result.budgeted).toBe(0);
    expect(result.spent).toBe(0);
    expect(result.remaining).toBe(0);
    expect(result.income).toBeNull();
  });
});

describe('getStatusDisplay', () => {
  it('returns display info for each status', () => {
    const onTrack = getStatusDisplay('on-track');
    expect(onTrack.label).toBe('On Track');
    expect(onTrack.className).toBeTruthy();

    const warning = getStatusDisplay('warning');
    expect(warning.label).toBe('Warning');

    const over = getStatusDisplay('over-budget');
    expect(over.label).toBe('Over');

    const notSet = getStatusDisplay('not-set');
    expect(notSet.label).toBe('No budget');
  });
});

describe('computeAllocationSummary', () => {
  it('computes totals for allocations within budget', () => {
    const result = computeAllocationSummary(50000, { groceries: 15000, dining: 10000 }, { code: 'INR', symbol: '₹', name: 'Indian Rupee' });

    expect(result.totalAllocated).toBe(25000);
    expect(result.unallocated).toBe(25000);
    expect(result.allocPct).toBe(50);
    expect(result.isOverAllocated).toBe(false);
  });

  it('detects over-allocation', () => {
    const result = computeAllocationSummary(10000, { groceries: 8000, dining: 5000 }, { code: 'INR', symbol: '₹', name: 'Indian Rupee' });

    expect(result.totalAllocated).toBe(13000);
    expect(result.unallocated).toBe(-3000);
    expect(result.allocPct).toBe(130);
    expect(result.isOverAllocated).toBe(true);
  });

  it('handles zero income', () => {
    const result = computeAllocationSummary(0, { groceries: 5000 }, { code: 'INR', symbol: '₹', name: 'Indian Rupee' });

    expect(result.allocPct).toBe(0);
    expect(result.isOverAllocated).toBe(true);
  });

  it('handles empty allocations', () => {
    const result = computeAllocationSummary(50000, {}, { code: 'INR', symbol: '₹', name: 'Indian Rupee' });

    expect(result.totalAllocated).toBe(0);
    expect(result.unallocated).toBe(50000);
    expect(result.allocPct).toBe(0);
    expect(result.isOverAllocated).toBe(false);
  });
});

it('counts negative stored debit magnitudes in spending', () => {
  expect(trackedAmounts([spend({ amount: -250 })], '2026-04')).toEqual({ shopping: 250 });
});

it('cancels fractional refunds exactly in either order and sums category balances in paise', () => {
  const a = spend({ amount: 100.04 });
  const b = spend({ amount: 128.05 });
  const c = refund({ amount: 228.09 });
  for (const rows of [[a,b,c], [a,c,b]]) {
    expect(computeBudgetProgress(null, rows, '2026-04')[0]).toMatchObject({ spent: 0, remaining: 0 });
  }
  const progress = computeBudgetProgress(null, [spend({amount: 0.1}), spend({categoryId:'dining', amount: 0.2})], '2026-04');
  expect(computeSummaryTotals(progress, null, INR)).toMatchObject({spent: 0.3, remaining: -0.3});
});

it('uses only billed INR and keeps current and earlier exclusions distinct', () => {
  const purchase = spend({amount: 2000});
  const usd = makeTransaction({ date: APR, amount:20, localCurrency:'USD', category:makeCategory('shopping') });
  const { progress, history } = track({allocations:[{categoryId:'shopping',amount:10000}]},
    [purchase, usd, makeTransaction({ date: APR, type: 'credit', transactionSubType: 'refund',
      amount: 10, localCurrency: 'USD', category: makeCategory('shopping') }),
      usd.cloneWith({date:'2026-03-15'}), usd.cloneWith({date:'2025-01-15'})], '2026-04', INR);
  expect(progress[0]).toMatchObject({ spent:2000, remaining:8000 });
  expect(history.excluded.map(x=>x.month)).toEqual(['2026-04','2026-04','2026-03']);
});

it('keeps the selected month usable when an earlier amount cannot be plotted accurately', () => {
  const earlier = spend({ date: new Date(2026, 2, 15), amount: 1.005 });
  const result = track(null, [earlier, spend({ amount: 25 })], '2026-04', INR);
  expect(result.progress[0].spent).toBe(25);
  expect(result.history.trendIssue).toBeTruthy();
  expect(() => track(null, [earlier], '2026-03', INR)).toThrow(/accurately/);
});

it('does not pass unsafe historical category totals to the graph', () => {
  const earlier = spend({ date: new Date(2026, 2, 15), amount: 50000000000000 });
  const result = track(null, [earlier, earlier, spend()], '2026-04', INR);
  expect(result.history.trendIssue).toBeTruthy();
  expect(result.progress[0].spent).toBe(100);
});
