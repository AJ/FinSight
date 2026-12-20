import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { autoFillFromTransactions } from './planFromTransactions';
import { makeCategory, makeTransaction } from '@tests/unit/factories';
import { getCurrencyByCode } from '@/lib/parsers/currencyDetector';
import { budgetUnits, BudgetAmountError } from '@/lib/budget/allocationMoney';

const currency = (code: string) => {
  const result = getCurrencyByCode(code);
  if (!result) throw new Error(`Unknown test currency: ${code}`);
  return result;
};
const history = (weights: Record<string, number>, code = 'INR') => Object.entries(weights).flatMap(
  ([id, amount]) => [7, 8, 9].map(month => makeTransaction({
    date: new Date(2026, month, 10), amount, category: makeCategory(id),
    localCurrency: code, transactionSubType: 'purchase',
  })));
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(2026, 9, 22)); });
afterEach(() => { vi.useRealTimers(); });

describe('Auto-fill whole-unit planning', () => {
  it.each([['USD', 1], ['JPY', 1], ['KWD', 1], ['INR', 101]] as const)(
    'conserves a small %s budget in whole units', (code, total) => {
      const transactions = history({ groceries: 10, dining: 10, shopping: 10 }, code);
      const before = JSON.stringify(transactions);
      const input = { month: '2026-11', localIncome: total, baseCurrency: currency(code), transactions };
      const result = autoFillFromTransactions(input);
      expect(result).not.toBeNull();
      expect(Object.values(result?.allocations ?? {}).every(Number.isInteger)).toBe(true);
      expect(Object.values(result?.allocations ?? {}).reduce((sum, value) => sum + budgetUnits(value, currency(code)), 0))
        .toBe(budgetUnits(total, currency(code)));
      expect(autoFillFromTransactions(input)).toEqual(result);
      expect(JSON.stringify(transactions)).toBe(before);
    });

  it.each([0.001, Number.MAX_VALUE])('rejects unsupported USD total %s without changing it', total => {
    const input = { month: '2026-11', localIncome: total, transactions: history({ groceries: 10 }, 'USD'), baseCurrency: currency('USD') };
    expect(() => autoFillFromTransactions(input)).toThrow(BudgetAmountError);
    expect(input.localIncome).toBe(total);
  });
  it('does not exceed a 30000 budget when the original independent rounding yields 31000', () => {
    const result = autoFillFromTransactions({ month: '2026-11', localIncome: 30000, baseCurrency: currency('INR'),
      transactions: history({ groceries: 5000, dining: 2000, transportation: 1000 }) });
    expect(result?.allocations).toEqual({ groceries: 18750, dining: 7500, transportation: 3750 });
  });

  it('does not round every category of a 100 USD budget to zero', () => {
    const result = autoFillFromTransactions({ month: '2026-11', localIncome: 100, baseCurrency: currency('USD'),
      transactions: history({ groceries: 10, dining: 10, shopping: 10 }, 'USD') });
    expect(result).not.toBeNull();
    const amounts = Object.values(result?.allocations ?? {});
    expect(amounts.every(value => value > 0)).toBe(true);
    expect(amounts.reduce((sum, value) => sum + Math.round(value * 100), 0)).toBe(10000);
    expect(amounts.slice().sort()).toEqual([33, 33, 34]);
  });
});

describe('Auto-fill category selection at exactly 90%', () => {
  it.each([
    [900, 100, 10000],
    [900.63, 100.07, 10000],
    [900.62, 100.07, 9000],
    [900.64, 100.07, 10000],
  ])('compares Groceries %s and Dining %s without a floating-point cutoff', (groceries, dining, expected) => {
    const input = { month: '2026-11', localIncome: 10000, baseCurrency: currency('INR'),
      transactions: history({ groceries, dining }) };
    const result = autoFillFromTransactions(input)!;
    expect(result.allocations).toEqual(expected === 10000 ? { groceries: 10000 } : { groceries: 9000, dining: 1000 });
    expect(result.hidden.includes('dining')).toBe(expected === 10000);
    expect(autoFillFromTransactions({ ...input, transactions: [...input.transactions].reverse() })).toEqual(result);
  });

  it('preserves half-paisa category medians when choosing categories', () => {
    const transactions = [900.04, 900.05, 100, 100.01].map((amount, i) => makeTransaction({
      date: i % 2 ? '2026-10-10' : '2026-09-10', amount, transactionSubType: 'purchase',
      category: makeCategory(i < 2 ? 'groceries' : 'dining'),
    }));
    expect(autoFillFromTransactions({ month: '2026-11', transactions, localIncome: 10000,
      baseCurrency: currency('INR') })?.allocations).toEqual({ groceries: 10000 });
  });
});
