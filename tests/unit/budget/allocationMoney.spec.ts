import { describe, expect, it } from 'vitest';
import { budgetUnits, budgetAmount, splitBudgetUnits, BudgetAmountError, wholeBudgetAmount, wholeBudgetIssue, wholeBudgetDraftIssue } from '@/lib/budget/allocationMoney';
import { computeAllocationSummary } from '@/lib/budget/progressCalculation';
import { currencyDecimalPlaces } from '@/lib/currencyPrecision';
const USD = { code: 'USD', symbol: '$', name: 'US Dollar' };
const JPY = { code: 'JPY', symbol: '¥', name: 'Japanese Yen' };
const KWD = { code: 'KWD', symbol: 'KD', name: 'Kuwaiti Dinar' };

describe('whole-unit planning policy', () => {
  it.each([0, 1, 100, 50001])('accepts %s whole units', amount => {
    expect(wholeBudgetAmount(amount, USD)).toBe(amount);
    expect(wholeBudgetIssue(amount, USD)).toBeUndefined();
  });
  it.each([0.01, 33.33, -1, NaN, Infinity, 1e20])('rejects %s instead of silently changing it', amount => {
    expect(() => wholeBudgetAmount(amount, USD)).toThrow(BudgetAmountError);
    expect(wholeBudgetIssue(amount, USD)).toBeTruthy();
  });
  it('blocks decimal totals and categories at the Save boundary without changing historical precision', () => {
    expect(wholeBudgetDraftIssue(100.5, {}, USD)).toContain('whole numbers');
    expect(wholeBudgetDraftIssue(100, { groceries: 50.5 }, USD)).toContain('whole numbers');
    expect(wholeBudgetDraftIssue(100, { groceries: 50 }, USD)).toBeUndefined();
    expect(budgetUnits(50.5, USD)).toBe(5050);
    expect(computeAllocationSummary(100.5, { groceries: 50.5 }, USD).totalAllocated).toBe(50.5);
  });
});

describe('budget money boundaries', () => {
  it.each([[USD, 2, 0.29, 29], [JPY, 0, 29, 29], [KWD, 3, 0.029, 29]] as const)(
    'preserves %j at its configured precision', (currency, digits, amount, units) => {
      expect(currencyDecimalPlaces(currency.code)).toBe(digits);
      expect(budgetUnits(amount, currency)).toBe(units);
      expect(budgetAmount(units, currency)).toBe(amount);
    });
  it.each([-1, NaN, Infinity, -Infinity, 0.001, 0.30000000000000004, 1e20])(
    'rejects invalid/unsupported USD input %s without rounding', amount => {
      expect(() => budgetUnits(amount, USD)).toThrow(BudgetAmountError);
    });
  it('rejects fractional yen and loss of precision converting large unit counts back to numbers', () => {
    expect(() => budgetUnits(0.5, JPY)).toThrow(/0 decimal places/);
    expect(() => budgetAmount(Number.MAX_SAFE_INTEGER, USD)).toThrow(BudgetAmountError);
  });
  it('supports a negative unallocated remainder, not a negative input allocation', () => {
    expect(budgetAmount(-29, USD)).toBe(-0.29);
    expect(() => budgetUnits(-0.29, USD)).toThrow();
  });
});

describe('largest-remainder allocation', () => {
  it.each([0, 1, 2, 3, 99, 100, 10001, 1e12, Number.MAX_SAFE_INTEGER])('conserves exactly %s units', total => {
    const weights = [['a', 5], ['b', 2], ['c', 1]] as const;
    const before = JSON.stringify(weights);
    const result = splitBudgetUnits(total, weights);
    expect(Object.values(result).every(value => Number.isSafeInteger(value) && value >= 0)).toBe(true);
    expect(Object.values(result).reduce((sum, value) => sum + BigInt(value), BigInt(0))).toBe(BigInt(total));
    expect(JSON.stringify(weights)).toBe(before);
  });
  it('uses stable supplied order for ties, including a budget below the category count', () => {
    expect(splitBudgetUnits(1, [['z', 1], ['a', 1], ['b', 1]])).toEqual({ z: 1, a: 0, b: 0 });
    expect(splitBudgetUnits(10000, [['z', 1], ['a', 1], ['b', 1]])).toEqual({ z: 3334, a: 3333, b: 3333 });
  });
  it('handles extreme finite weights without overflowing a multiplication or losing units', () => {
    expect(splitBudgetUnits(100, [['small', 1e-308], ['large', 1e308]])).toEqual({ small: 0, large: 100 });
    expect(splitBudgetUnits(100, [['a', 1e308], ['b', 1e308]])).toEqual({ a: 50, b: 50 });
  });
  it.each([-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects invalid unit total %s', total => {
    expect(() => splitBudgetUnits(total, [['a', 1]])).toThrow(BudgetAmountError);
  });
  it('rejects empty, invalid and duplicate weights', () => {
    for (const weights of [[], [['a', 0]], [['a', -1]], [['a', Infinity]], [['a', NaN]], [['a', 1], ['a', 2]]] as const) {
      expect(() => splitBudgetUnits(100, weights)).toThrow(BudgetAmountError);
    }
  });
});

describe('allocation summary and save readiness', () => {
  it('does not mark exact decimal allocations as overallocated due to binary addition', () => {
    expect(computeAllocationSummary(0.3, { a: 0.1, b: 0.2 }, USD)).toEqual({
      totalAllocated: 0.3, unallocated: 0, allocPct: 100, isOverAllocated: false,
    });
  });
  it('detects one-cent over-allocation without a tolerance that could hide it', () => {
    expect(computeAllocationSummary(0.3, { a: 0.1, b: 0.21 }, USD)).toMatchObject({
      totalAllocated: 0.31, unallocated: -0.01, isOverAllocated: true,
    });
  });
  it('handles three-decimal totals and explicitly blocks invalid precision', () => {
    expect(computeAllocationSummary(0.003, { a: 0.001, b: 0.002 }, KWD).unallocated).toBe(0);
    expect(computeAllocationSummary(1, { a: 0.001 }, USD).validationIssue).toContain('2 decimal places');
    expect(computeAllocationSummary(1, { a: NaN }, USD).validationIssue).toBeTruthy();
  });
});
