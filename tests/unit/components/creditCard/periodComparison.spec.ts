import { filterCCSpendTransactions } from '@/components/creditCard/spendingAggregation';
import { describe, it, expect } from 'vitest';
import { startOfMonth, endOfMonth } from 'date-fns';
import {
  computePeriodRanges,
  filterByPeriod,
  aggregateByCategory,
  getSortedCategoriesByCurrentSpend,
  formatPeriodLabel,
  computePeriodComparison,
  type PeriodData,
} from '@/components/creditCard/periodComparison';
import { makeTransaction, makeCategory } from '@tests/unit/factories';
import { SourceType } from '@/types';
import type { Transaction } from '@/types';
import { computeChangePercent, computeFlowMetrics } from '@/lib/analytics';

describe('signed card comparison acceptance', () => {
  it('deducts cashback once and retains signed totals using the active comparison calculation', () => {
    const rows = [
      makeTransaction({ amount: 1000, date: new Date(2024, 0, 15), transactionSubType: 'purchase', sourceType: SourceType.CreditCard }),
      makeTransaction({ amount: 100, date: new Date(2024, 0, 15), type: 'credit', transactionSubType: 'rewards', sourceType: SourceType.CreditCard }),
      makeTransaction({ amount: 500, date: new Date(2024, 1, 15), transactionSubType: 'purchase', sourceType: SourceType.CreditCard }),
      makeTransaction({ amount: 700, date: new Date(2024, 1, 15), type: 'credit', transactionSubType: 'refund', sourceType: SourceType.CreditCard }),
    ];
    const result = computePeriodComparison(rows, 1, new Date(2024, 1, 29));
    expect(result.currentData.total).toBe(-200);
    expect(result.previousData.total).toBe(900);
    expect(result.previousData.cashback).toBe(100);
    expect(result.change).toBeCloseTo(-122.222222);
    expect(computeChangePercent(900, -200)).toBe(550);
  });
  const date = new Date(2025, 2, 10);
  const row = (amount: number, subtype: string, category: string, type: 'debit' | 'credit') =>
    makeTransaction({ date, amount, transactionSubType: subtype, category: makeCategory(category), type, sourceType: SourceType.CreditCard });

  it('reconciles category refunds and separate cashback without including a bill payment', () => {
    const result = computePeriodComparison([
      row(1000, 'purchase', 'groceries', 'debit'), row(200, 'refund', 'groceries', 'credit'),
      row(50, 'rewards', 'cashback', 'credit'), row(900, 'debt', 'cc_bill_payment', 'credit'),
    ], 1, date);
    expect(result.currentData.total).toBe(750);
    expect(result.currentData.byCategory.get('groceries')).toBe(800);
    expect(result.currentData.byCategory.has('cashback')).toBe(false);
    expect(result.currentData.cashback).toBe(50);
    expect(result.change).toBeNull();
  });

  it('retains a refund-only category as negative and never clamps net spending', () => {
    const result = computePeriodComparison([row(60, 'refund', 'shopping', 'credit')], 1, date);
    expect(result.currentData.total).toBe(-60);
    expect(result.currentData.byCategory.get('shopping')).toBe(-60);
    expect(result.sortedCategories).toEqual(['shopping']);
  });

  it('rejects a zero baseline but measures movement against the magnitude of negative spending', () => {
    expect(computeChangePercent(100, 0)).toBeNull();
    expect(computeChangePercent(-60, -20)).toBe(-200);
  });

  it('matches central net spending, preserves cancelled groups and is independent of input order', () => {
    const rows = [row(100, 'purchase', 'groceries', 'debit'), row(100, 'refund', 'groceries', 'credit'),
      row(30, 'charge', 'taxes', 'debit'), row(20, 'bank_charge', 'fees', 'debit'),
      row(10, 'interest', 'interest', 'debit'), row(200, 'withdrawal', 'cash_withdrawal', 'debit'),
      row(40, 'rewards', 'cashback', 'credit'), row(90, 'adjustment', 'adjustment', 'debit'),
      row(80, 'self_transfer', 'transfer', 'credit'), row(900, 'debt', 'cc_bill_payment', 'credit')];
    const before = rows.map(transaction => transaction.toJSON());
    const result = computePeriodComparison(rows, 1, date);
    expect(result.currentData.total).toBe(220);
    expect(result.currentData.byCategory.get('groceries')).toBe(0);
    expect([...result.currentData.byCategory.values()].reduce((sum, amount) => sum + amount, 0) - result.currentData.cashback).toBe(220);
    expect(computeFlowMetrics(rows, result.currentPeriod, 'credit_card').spend).toBe(220);
    expect(computePeriodComparison([...rows].reverse(), 1, date).currentData.total).toBe(220);
    expect(computePeriodComparison([...rows].reverse(), 1, date).sortedCategories).toEqual(result.sortedCategories);
    expect(rows.map(transaction => transaction.toJSON())).toEqual(before);
  });

  it('keeps cashback-only and zero-cashback periods out of category totals', () => {
    const result = aggregateByCategory([row(50, 'rewards', 'cashback', 'credit'), row(0, 'rewards', 'cashback', 'credit')]);
    expect(result.total).toBe(-50);
    expect(result.cashback).toBe(50);
    expect(result.byCategory).toEqual(new Map());
    expect(result.categoryMoney.size).toBe(0);
    expect(result.cashbackMoney).toMatchObject({ status: 'ready', entryCount: 2 });
  });

  it('respects exact calendar endpoints, excluding invalid and out-of-period dates', () => {
    const ranges = computePeriodRanges(1, date);
    const at = (value: Date) => {
      const transaction = row(10, 'purchase', 'groceries', 'debit');
      Object.defineProperty(transaction, 'date', { value });
      return transaction;
    };
    const result = computePeriodComparison([at(ranges.current.start), at(ranges.current.end),
      at(new Date(ranges.current.end.getTime() + 1)), at(new Date(ranges.current.start.getTime() - 1)), at(new Date(NaN))], 1, date);
    expect(result.currentData.total).toBe(20);
    expect(result.previousData.total).toBe(10);
  });

  it.each([0, -1, 1.5, NaN, Infinity])('rejects invalid month count %s', months => {
    expect(() => computePeriodRanges(months, date)).toThrow();
  });
  it('rejects an invalid reference date', () => {
    expect(() => computePeriodRanges(1, new Date(NaN))).toThrow();
  });
});

interface TxnOverrides {
  date: Date;
  sourceType?: SourceType;
  type?: 'debit' | 'credit';
  transactionSubType?: string;
  amount?: number;
  categoryId?: string;
}

// Default = a credit-card purchase (CC source + debit purchase → 'spend'). Overrides select the
// non-spend shapes the filters care about: unsupported CC income and a bank
// source (filtered out by sourceType regardless of role).
function txn(overrides: TxnOverrides): Transaction {
  return makeTransaction({
    date: overrides.date,
    sourceType: overrides.sourceType ?? SourceType.CreditCard,
    type: overrides.type ?? 'debit',
    transactionSubType: overrides.transactionSubType ?? 'purchase',
    amount: overrides.amount ?? 100,
    category: makeCategory(overrides.categoryId ?? 'other'),
  });
}

describe('computePeriodRanges', () => {
  it('computes ranges for 1 month', () => {
    const ref = new Date(2025, 2, 15);
    const { current, previous } = computePeriodRanges(1, ref);

    expect(current.start).toEqual(startOfMonth(ref));
    expect(current.end).toEqual(endOfMonth(ref));
    expect(previous.start).toEqual(new Date(2025, 1, 1));
    expect(previous.end).toEqual(endOfMonth(new Date(2025, 1, 1)));
  });

  it('computes ranges for 3 months', () => {
    const ref = new Date(2025, 2, 15);
    const { current, previous } = computePeriodRanges(3, ref);

    expect(current.start).toEqual(new Date(2025, 0, 1));
    expect(current.end).toEqual(endOfMonth(ref));
    expect(previous.start).toEqual(new Date(2024, 9, 1));
    expect(previous.end).toEqual(endOfMonth(new Date(2024, 11, 1)));
  });

  it('computes ranges for 6 months', () => {
    const ref = new Date(2025, 5, 15);
    const { current, previous } = computePeriodRanges(6, ref);

    expect(current.start).toEqual(new Date(2025, 0, 1));
    expect(current.end).toEqual(endOfMonth(ref));
    expect(previous.start).toEqual(new Date(2024, 6, 1));
    expect(previous.end).toEqual(endOfMonth(new Date(2024, 11, 1)));
  });

  it('defaults to now when no reference date given', () => {
    const { current } = computePeriodRanges(1);
    const now = new Date();

    expect(current.start.getDate()).toBe(1);
    expect(current.end.getMonth()).toBe(now.getMonth());
  });
});

describe('filterCCSpendTransactions', () => {
  it('keeps only CC spend (credit-card purchases)', () => {
    const txns = [
      txn({ date: new Date('2025-03-01'), amount: 100 }), // CC purchase → kept
      txn({ date: new Date('2025-03-01'), type: 'credit', transactionSubType: 'income', amount: 50 }), // CC income credit → not spend
      txn({ date: new Date('2025-03-01'), sourceType: SourceType.Bank, amount: 200 }), // bank → wrong source
    ];

    const result = filterCCSpendTransactions(txns);
    expect(result).toHaveLength(1);
    expect(result[0].amount).toBe(100);
  });

  it('returns empty for no CC transactions', () => {
    const txns = [
      txn({ date: new Date('2025-03-01'), sourceType: SourceType.Bank, amount: 100 }),
    ];

    expect(filterCCSpendTransactions(txns)).toHaveLength(0);
  });
});

describe('filterByPeriod', () => {
  const txns = [
    txn({ date: new Date('2025-01-15'), amount: 100 }),
    txn({ date: new Date('2025-02-15'), amount: 200 }),
    txn({ date: new Date('2025-03-15'), amount: 300 }),
  ];

  it('filters transactions within date range', () => {
    const result = filterByPeriod(txns, new Date('2025-02-01'), new Date('2025-02-28'));
    expect(result).toHaveLength(1);
    expect(result[0].amount).toBe(200);
  });

  it('includes boundary dates', () => {
    const result = filterByPeriod(txns, new Date('2025-01-15'), new Date('2025-01-15'));
    expect(result).toHaveLength(1);
  });

  it('returns empty when no transactions in range', () => {
    const result = filterByPeriod(txns, new Date('2025-04-01'), new Date('2025-04-30'));
    expect(result).toHaveLength(0);
  });
});

describe('aggregateByCategory', () => {
  it('aggregates totals by category', () => {
    const txns = [
      txn({ date: new Date('2025-03-01'), amount: 100, categoryId: 'food' }),
      txn({ date: new Date('2025-03-01'), amount: 200, categoryId: 'food' }),
      txn({ date: new Date('2025-03-01'), amount: 150, categoryId: 'transport' }),
    ];

    const result = aggregateByCategory(txns);
    expect(result.total).toBe(450);
    expect(result.byCategory.get('food')).toBe(300);
    expect(result.byCategory.get('transport')).toBe(150);
  });

  it('returns zero total for empty input', () => {
    const result = aggregateByCategory([]);
    expect(result.total).toBe(0);
    expect(result.byCategory.size).toBe(0);
  });

  it('uses absolute value of amounts', () => {
    const txns = [
      // A negative stored amount still contributes its magnitude.
      makeTransaction({
        date: new Date('2025-03-01'),
        amount: -100,
        category: makeCategory('food'),
        sourceType: SourceType.CreditCard,
      }),
    ];

    const result = aggregateByCategory(txns);
    expect(result.total).toBe(100);
  });
});

describe('computeChangePercent', () => {
  it('computes positive change', () => {
    expect(computeChangePercent(150, 100)).toBe(50);
  });

  it('computes negative change', () => {
    expect(computeChangePercent(50, 100)).toBe(-50);
  });

  it('returns no percentage when previous is 0', () => {
    expect(computeChangePercent(100, 0)).toBeNull();
  });

  it('returns no percentage when both are 0', () => {
    expect(computeChangePercent(0, 0)).toBeNull();
  });

  it('returns 0 when both are equal', () => {
    expect(computeChangePercent(100, 100)).toBe(0);
  });

  it.each([
    [-50, -100, 50], [100, -100, 200], [-200, -100, -100],
    [0, -100, 100], [-100, -100, 0], [100, -50, 300],
  ])('measures current %s against negative previous %s as %s percent', (current, previous, expected) => {
    expect(computeChangePercent(current, previous)).toBe(expected);
  });
});

describe('getSortedCategoriesByCurrentSpend', () => {
  it('merges categories from both periods sorted by current amount desc', () => {
    const current: Pick<PeriodData, 'total' | 'cashback' | 'byCategory'> = {
      total: 300,
      cashback: 0,
      byCategory: new Map([['food', 200], ['transport', 100]]),
    };
    const previous: Pick<PeriodData, 'total' | 'cashback' | 'byCategory'> = {
      total: 250,
      cashback: 0,
      byCategory: new Map([['food', 150], ['entertainment', 100]]),
    };

    const result = getSortedCategoriesByCurrentSpend(current, previous);
    expect(result).toEqual(['food', 'transport', 'entertainment']);
  });

  it('handles empty current period', () => {
    const current: Pick<PeriodData, 'total' | 'cashback' | 'byCategory'> = { total: 0, cashback: 0, byCategory: new Map() };
    const previous: Pick<PeriodData, 'total' | 'cashback' | 'byCategory'> = {
      total: 100,
      cashback: 0,
      byCategory: new Map([['food', 100]]),
    };

    const result = getSortedCategoriesByCurrentSpend(current, previous);
    expect(result).toEqual(['food']);
  });

  it('handles empty previous period', () => {
    const current: Pick<PeriodData, 'total' | 'cashback' | 'byCategory'> = {
      total: 100,
      cashback: 0,
      byCategory: new Map([['food', 100]]),
    };
    const previous: Pick<PeriodData, 'total' | 'cashback' | 'byCategory'> = { total: 0, cashback: 0, byCategory: new Map() };

    const result = getSortedCategoriesByCurrentSpend(current, previous);
    expect(result).toEqual(['food']);
  });

  it('handles both empty', () => {
    const current: Pick<PeriodData, 'total' | 'cashback' | 'byCategory'> = { total: 0, cashback: 0, byCategory: new Map() };
    const previous: Pick<PeriodData, 'total' | 'cashback' | 'byCategory'> = { total: 0, cashback: 0, byCategory: new Map() };

    expect(getSortedCategoriesByCurrentSpend(current, previous)).toEqual([]);
  });
});

describe('formatPeriodLabel', () => {
  it('formats single month as "MMM yyyy"', () => {
    const result = formatPeriodLabel(new Date('2025-03-01'), new Date('2025-03-31'));
    expect(result).toBe('Mar 2025');
  });

  it('formats multi-month as "MMM yyyy - MMM yyyy"', () => {
    const result = formatPeriodLabel(new Date('2025-01-01'), new Date('2025-03-31'));
    expect(result).toBe('Jan 2025 - Mar 2025');
  });

  it('formats same month different year', () => {
    const result = formatPeriodLabel(new Date('2024-03-01'), new Date('2025-03-31'));
    expect(result).toBe('Mar 2024 - Mar 2025');
  });
});

describe('computePeriodComparison', () => {
  it('computes full comparison across two periods', () => {
    const txns = [
      // Current period (Mar 2025) CC spend
      txn({ date: new Date('2025-03-10'), amount: 500, categoryId: 'food' }),
      txn({ date: new Date('2025-03-15'), amount: 300, categoryId: 'transport' }),
      // Previous period (Feb 2025) CC spend
      txn({ date: new Date('2025-02-10'), amount: 400, categoryId: 'food' }),
      txn({ date: new Date('2025-02-15'), amount: 200, categoryId: 'entertainment' }),
      // Bank spend — excluded by source
      txn({ date: new Date('2025-03-10'), sourceType: SourceType.Bank, amount: 1000 }),
    ];

    const result = computePeriodComparison(txns, 1, new Date(2025, 2, 15));

    expect(result.currentData.total).toBe(800);
    expect(result.previousData.total).toBe(600);
    expect(result.change).toBeCloseTo(33.33);
    expect(result.sortedCategories).toEqual(['food', 'transport', 'entertainment']);
  });

  it('returns no percentage for empty previous period', () => {
    const txns = [
      txn({ date: new Date('2025-03-10'), amount: 500, categoryId: 'food' }),
    ];

    const result = computePeriodComparison(txns, 1, new Date(2025, 2, 15));

    expect(result.currentData.total).toBe(500);
    expect(result.previousData.total).toBe(0);
    expect(result.change).toBeNull();
  });

  it('returns empty results for no CC transactions', () => {
    const txns = [
      txn({ date: new Date('2025-03-10'), sourceType: SourceType.Bank, amount: 500 }),
    ];

    const result = computePeriodComparison(txns, 1, new Date(2025, 2, 15));

    expect(result.currentData.total).toBe(0);
    expect(result.previousData.total).toBe(0);
    expect(result.change).toBeNull();
    expect(result.sortedCategories).toEqual([]);
  });

  it('includes period ranges in result', () => {
    const ref = new Date(2025, 2, 15);
    const result = computePeriodComparison([], 1, ref);

    expect(result.currentPeriod.start).toEqual(startOfMonth(ref));
    expect(result.currentPeriod.end).toEqual(endOfMonth(ref));
    expect(result.previousPeriod.start).toEqual(new Date(2025, 1, 1));
    expect(result.previousPeriod.end).toEqual(endOfMonth(new Date(2025, 1, 1)));
  });
});

describe('billed currency precision', () => {
  it.each([
    ['INR', 10.10, 20.20, 30.30],
    ['JPY', 11, 22, 33],
    ['KWD', 1.001, 2.002, 3.003],
  ] as const)('cancels purchases exactly and preserves equal totals in %s', (code, first, second, total) => {
    const currency = { code, name: code, symbol: code };
    const entry = (amount: number, subtype = 'purchase', date = '2025-02-10') =>
      makeTransaction({ amount, currency, localCurrency: code, date, sourceType: SourceType.CreditCard,
        transactionSubType: subtype, type: subtype === 'purchase' ? 'debit' : 'credit',
        category: makeCategory(subtype === 'rewards' ? 'cashback' : 'groceries') });
    const march = new Date(2025, 2, 15);
    const purchases = [entry(first), entry(second)];
    const current = entry(total, 'purchase', '2025-03-01');
    for (const rows of [purchases, [...purchases].reverse()]) {
      const equal = computePeriodComparison([...rows, current], 1, march, currency);
      expect(equal.amountChange).toBe(0);
      expect(equal.change).toBe(0);
      const refund = entry(total, 'refund');
      for (const data of [[...rows, refund, current], [current, refund, ...rows]]) {
        const result = computePeriodComparison(data, 1, march, currency);
        expect(result.previousData.byCategory.get('groceries')).toBe(0);
        expect(result.previousData.total).toBe(0);
        expect(result.amountChange).toBe(total);
        expect(result.change).toBeNull();
      }
    }
    const cashback = aggregateByCategory([entry(total), entry(first, 'rewards'), entry(second, 'rewards')], currency);
    expect(cashback.cashback).toBe(total);
    expect(cashback.total).toBe(0);
    expect(cashback.byCategory.get('groceries')).toBe(total);
  });

  it('retains an eligible purchase with no saved category', () => {
    const purchase = makeTransaction({ amount: 75, sourceType: SourceType.CreditCard,
      transactionSubType: 'purchase' });
    // Normal construction supplies Other. Exercise a genuinely incomplete record.
    Object.defineProperty(purchase, 'category', { value: null });
    const period = aggregateByCategory([purchase]);
    expect(period.byCategory.get('uncategorized')).toBe(75);
    expect(period.total).toBe(75);
  });
});
