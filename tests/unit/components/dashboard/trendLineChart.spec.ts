import { describe, it, expect } from 'vitest';
import {
  shouldUseWeeklyPeriods,
  buildWeeklyPeriods,
  buildMonthlyPeriods,
  aggregateByPeriod,
  buildTrendData,
  buildTrendScope,
  formatTrendRange,
} from '@/components/dashboard/trendLineChartData';
import { makeTransaction, makeCategory } from '@tests/unit/factories';
import { SourceType } from '@/types';

describe('plotted bank trend range', () => {
  it('shows the capped twelve calendar months rather than the full imported history', () => {
    const rows = [
      makeTransaction({ date: new Date(2024, 0, 15), sourceType: SourceType.Bank }),
      makeTransaction({ date: new Date(2025, 5, 15), sourceType: SourceType.Bank }),
      makeTransaction({ date: new Date(2026, 0, 15), sourceType: SourceType.CreditCard }),
    ];
    const before = rows.map(row => row.toJSON());
    const scope = buildTrendScope(rows);
    expect(scope.periods).toHaveLength(12);
    expect(formatTrendRange(scope.periods, scope.isWeekly)).toBe('Jul 2024 – Jun 2025');
    expect(buildTrendData(rows).labels).toEqual(scope.periods.map(period => period.label));
    expect(rows.map(row => row.toJSON())).toEqual(before);
  });
  it.each([3, 12])('shows the actual range for %i months without inventing twelve months', months => {
    const scope = buildTrendScope([
      makeTransaction({ date: new Date(2025, 0, 15), sourceType: SourceType.Bank }),
      makeTransaction({ date: new Date(2025, months - 1, 15), sourceType: SourceType.Bank }),
    ]);
    expect(scope.periods).toHaveLength(months);
    expect(formatTrendRange(scope.periods, scope.isWeekly)).toBe(months === 3 ? 'Jan 2025 – Mar 2025' : 'Jan 2025 – Dec 2025');
  });
  it('uses full weekly bucket dates across a year boundary', () => {
    const scope = buildTrendScope([
      makeTransaction({ date: new Date(2025, 11, 31), sourceType: SourceType.Bank }),
      makeTransaction({ date: new Date(2026, 0, 2), sourceType: SourceType.Bank }),
    ]);
    expect(scope.isWeekly).toBe(true);
    expect(formatTrendRange(scope.periods, scope.isWeekly)).toBe('29 Dec 2025 – 4 Jan 2026');
  });
  it('does not fabricate a date range without bank periods', () => {
    const scope = buildTrendScope([makeTransaction({ sourceType: SourceType.CreditCard })]);
    expect(formatTrendRange(scope.periods, scope.isWeekly)).toBeNull();
  });
  it('does not repeat a single month', () => {
    expect(formatTrendRange(buildMonthlyPeriods(new Date(2025, 0, 10), new Date(2025, 0, 25)), false)).toBe('Jan 2025');
  });
});

describe('shouldUseWeeklyPeriods', () => {
  it('returns true for 7 or fewer weeks', () => {
    const first = new Date(2025, 0, 6);
    const last = new Date(2025, 0, 12);
    expect(shouldUseWeeklyPeriods(first, last)).toBe(true);
  });

  it('returns false for more than 7 weeks', () => {
    const first = new Date(2025, 0, 1);
    const last = new Date(2025, 2, 31);
    expect(shouldUseWeeklyPeriods(first, last)).toBe(false);
  });

  it('returns true at exactly 7-week boundary', () => {
    const first = new Date(2025, 0, 6);
    const last = new Date(2025, 1, 17);
    expect(shouldUseWeeklyPeriods(first, last)).toBe(true);
  });

  it('returns true for same date (0 weeks)', () => {
    const d = new Date(2025, 0, 15);
    expect(shouldUseWeeklyPeriods(d, d)).toBe(true);
  });
});

describe('buildWeeklyPeriods', () => {
  it('generates weekly periods from first to last', () => {
    const first = new Date(2025, 0, 6);
    const last = new Date(2025, 0, 19);

    const periods = buildWeeklyPeriods(first, last);
    expect(periods.length).toBeGreaterThanOrEqual(2);
    expect(periods[0].label).toBeTruthy();
  });

  it('produces single period for same-week dates', () => {
    const first = new Date(2025, 0, 6);
    const last = new Date(2025, 0, 8);

    const periods = buildWeeklyPeriods(first, last);
    expect(periods).toHaveLength(1);
  });

  it('snaps mid-week start date to Monday', () => {
    const wed = new Date(2025, 0, 8);
    const fri = new Date(2025, 0, 10);

    const periods = buildWeeklyPeriods(wed, fri);
    expect(periods).toHaveLength(1);
    expect(periods[0].start.getDay()).toBe(1);
  });
});

describe('buildMonthlyPeriods', () => {
  it('generates monthly periods', () => {
    const first = new Date(2025, 0, 15);
    const last = new Date(2025, 2, 20);

    const periods = buildMonthlyPeriods(first, last);
    expect(periods).toHaveLength(3);
    expect(periods[0].label).toBe('Jan 2025');
    expect(periods[2].label).toBe('Mar 2025');
  });

  it('caps at maxMonths', () => {
    const first = new Date(2024, 0, 1);
    const last = new Date(2025, 11, 31);

    const periods = buildMonthlyPeriods(first, last, 12);
    expect(periods).toHaveLength(12);
  });

  it('produces single period for same-month dates', () => {
    const first = new Date(2025, 0, 10);
    const last = new Date(2025, 0, 25);

    const periods = buildMonthlyPeriods(first, last);
    expect(periods).toHaveLength(1);
    expect(periods[0].label).toBe('Jan 2025');
  });

  it('returns empty for maxMonths 0', () => {
    const first = new Date(2025, 0, 1);
    const last = new Date(2025, 2, 31);

    const periods = buildMonthlyPeriods(first, last, 0);
    expect(periods).toEqual([]);
  });
});

describe('aggregateByPeriod', () => {
  it('uses bank inflow/outflow including investments, repayments and receipts; excludes card activity', () => {
    const rows = [
      ['credit', 'income', 'income', 1000], ['debit', 'investment', 'investment', 400],
      ['debit', 'debt', 'cc_bill_payment', 200], ['debit', 'purchase', 'shopping', 300],
      ['credit', 'refund', 'shopping', 100], ['credit', 'rewards', 'cashback', 20],
      ['debit', 'withdrawal', 'cash_withdrawal', 500], ['debit', 'interest', 'interest', 30],
      ['debit', 'adjustment', 'adjustment', 10], ['credit', 'adjustment', 'adjustment', 5],
    ] as const;
    const transactions = rows.map(([type, transactionSubType, category, amount]) => makeTransaction({
      type, transactionSubType, category: makeCategory(category), amount, date: new Date(2025, 0, 15), sourceType: SourceType.Bank,
    }));
    transactions.push(makeTransaction({ type: 'credit', transactionSubType: 'income', amount: 900, date: new Date(2025, 0, 15), sourceType: SourceType.CreditCard }));
    transactions.push(makeTransaction({ type: 'debit', transactionSubType: 'purchase', amount: 900, date: new Date(2025, 0, 15), sourceType: SourceType.CreditCard }));
    const before = transactions.map(t => t.toJSON());
    expect(aggregateByPeriod(transactions, [{ start: new Date(2025, 0, 1), end: new Date(2025, 0, 31), label: 'Jan' }])).toEqual({
      incomeByPeriod: [1125], expensesByPeriod: [1440],
    });
    expect(transactions.map(t => t.toJSON())).toEqual(before);
  });

  it('aggregates income and expenses per period', () => {
    const txns = [
      makeTransaction({ date: new Date(2025, 0, 10), amount: 5000, type: 'credit', category: makeCategory('salary', false) }),
      makeTransaction({ date: new Date(2025, 0, 15), amount: 2000, type: 'debit', category: makeCategory('food', true) }),
      makeTransaction({ date: new Date(2025, 1, 10), amount: 3000, type: 'credit', category: makeCategory('salary', false) }),
    ];

    const periods = [
      { start: new Date(2025, 0, 1), end: new Date(2025, 0, 31), label: 'Jan 2025' },
      { start: new Date(2025, 1, 1), end: new Date(2025, 1, 28), label: 'Feb 2025' },
    ];

    const { incomeByPeriod, expensesByPeriod } = aggregateByPeriod(txns, periods);
    expect(incomeByPeriod).toEqual([5000, 3000]);
    expect(expensesByPeriod).toEqual([2000, 0]);
  });

  it('returns zeros for empty periods', () => {
    const periods = [
      { start: new Date(2025, 0, 1), end: new Date(2025, 0, 31), label: 'Jan' },
    ];

    const { incomeByPeriod, expensesByPeriod } = aggregateByPeriod([], periods);
    expect(incomeByPeriod).toEqual([0]);
    expect(expensesByPeriod).toEqual([0]);
  });

  it('handles transactions with excluded category (neither income nor expense)', () => {
    const txns = [
      makeTransaction({ date: new Date(2025, 0, 10), amount: 100, type: 'debit', transactionSubType: 'self_transfer', category: makeCategory('transfer', false) }),
    ];
    const periods = [
      { start: new Date(2025, 0, 1), end: new Date(2025, 0, 31), label: 'Jan' },
    ];

    const { incomeByPeriod, expensesByPeriod } = aggregateByPeriod(txns, periods);
    expect(incomeByPeriod).toEqual([0]);
    expect(expensesByPeriod).toEqual([0]);
  });

  it('counts a bank purchase as outflow even when its category is missing', () => {
    const purchase = makeTransaction({
      date: '2025-01-10', sourceType: SourceType.Bank, type: 'debit',
      transactionSubType: 'purchase', amount: 100,
    });
    Object.defineProperty(purchase, 'category', { value: null });
    const january = buildMonthlyPeriods(new Date(2025, 0, 1), new Date(2025, 0, 31));

    expect(aggregateByPeriod([purchase], january)).toEqual({
      incomeByPeriod: [0], expensesByPeriod: [100],
    });
  });

  it('counts a negative bank debit as positive outflow', () => {
    const debit = makeTransaction({
      date: '2025-01-10', sourceType: SourceType.Bank, type: 'debit',
      transactionSubType: 'purchase', category: makeCategory('food', true),
    });
    // The factory normalizes the sign during import. Exercise the chart with a signed value.
    Object.defineProperty(debit, 'amount', { value: -500 });
    const january = buildMonthlyPeriods(new Date(2025, 0, 1), new Date(2025, 0, 31));

    expect(aggregateByPeriod([debit], january)).toEqual({
      incomeByPeriod: [0], expensesByPeriod: [500],
    });
  });

  it('returns empty arrays for empty periods', () => {
    const { incomeByPeriod, expensesByPeriod } = aggregateByPeriod([], []);
    expect(incomeByPeriod).toEqual([]);
    expect(expensesByPeriod).toEqual([]);
  });
});

describe('buildTrendData', () => {
  it('returns empty for no transactions', () => {
    const result = buildTrendData([]);
    expect(result.labels).toEqual([]);
    expect(result.incomeByPeriod).toEqual([]);
    expect(result.expensesByPeriod).toEqual([]);
  });

  it('returns no periods or totals when every bank date is invalid', () => {
    const rows = [
      makeTransaction({ sourceType: SourceType.Bank, type: 'credit', transactionSubType: 'income', amount: 1000 }),
      makeTransaction({ sourceType: SourceType.Bank, type: 'debit', transactionSubType: 'purchase', amount: 250 }),
    ];
    for (const row of rows) Object.defineProperty(row, 'date', { value: new Date(NaN) });

    expect(buildTrendData(rows)).toEqual({
      labels: [], incomeByPeriod: [], expensesByPeriod: [], isWeekly: false,
    });
  });

  it('builds monthly trend for long date ranges', () => {
    const txns = [
      makeTransaction({ date: new Date(2025, 0, 10), amount: 5000, type: 'credit', category: makeCategory('salary', false) }),
      makeTransaction({ date: new Date(2025, 0, 15), amount: 2000, type: 'debit', category: makeCategory('food', true) }),
      makeTransaction({ date: new Date(2025, 5, 10), amount: 3000, type: 'credit', category: makeCategory('salary', false) }),
      makeTransaction({ date: new Date(2025, 5, 15), amount: 1000, type: 'debit', category: makeCategory('food', true) }),
    ];

    const result = buildTrendData(txns);
    expect(result.isWeekly).toBe(false);
    expect(result.labels).toHaveLength(6);
    expect(result.incomeByPeriod[0]).toBe(5000);
    expect(result.expensesByPeriod[0]).toBe(2000);
    expect(result.incomeByPeriod[5]).toBe(3000);
    expect(result.expensesByPeriod[5]).toBe(1000);
  });

  it('builds weekly trend for short date ranges', () => {
    const txns = [
      makeTransaction({ date: new Date(2025, 0, 6), amount: 1000, type: 'credit', category: makeCategory('salary', false) }),
      makeTransaction({ date: new Date(2025, 0, 8), amount: 500, type: 'debit', category: makeCategory('food', true) }),
    ];

    const result = buildTrendData(txns);
    expect(result.isWeekly).toBe(true);
    expect(result.labels.length).toBeGreaterThanOrEqual(1);
  });

  it('does not mutate the input transactions or attach a dateObj', () => {
    // The store's array and objects are shared; the builder must sort on a copy and must
    // not scribble a dateObj onto the caller's transactions.
    const t1 = makeTransaction({ date: new Date(2025, 5, 10), amount: 3000, type: 'credit', category: makeCategory('salary', false) });
    const t2 = makeTransaction({ date: new Date(2025, 0, 10), amount: 1000, type: 'debit', category: makeCategory('food', true) });
    const txns = [t1, t2];

    buildTrendData(txns);

    // Input order preserved (the sort did not reorder the caller's array).
    expect(txns[0]).toBe(t1);
    expect(txns[1]).toBe(t2);
    // No phantom field written onto the caller's objects.
    expect('dateObj' in t1).toBe(false);
    expect('dateObj' in t2).toBe(false);
  });

  it('handles single transaction', () => {
    const result = buildTrendData([
      makeTransaction({ date: new Date(2025, 0, 10), amount: 500, type: 'credit', category: makeCategory('salary', false) }),
    ]);

    expect(result.labels).toHaveLength(1);
    expect(result.isWeekly).toBe(true);
  });
});
