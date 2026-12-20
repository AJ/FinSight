import { describe, expect, it } from 'vitest';
import { format } from 'date-fns';
import { budgetMonthDate, parseBudgetMonth } from '@/lib/budget/budgetMonth';

describe('budget calendar month', () => {
  it.each(['2025-12', '2026-01', '2026-03', '9999-12'])('round-trips %s as a local calendar month', month => {
    const date = parseBudgetMonth(month);
    expect(date).not.toBeNull();
    expect(format(date!, 'yyyy-MM-dd')).toBe(`${month}-01`);
    expect(budgetMonthDate(month)).toEqual(date);
  });

  it.each(['', '2026-13', '2026-00', '2026-3', '26-03', '2026-03-01', '0000-01', '2026-03junk'])
    ('rejects malformed month %s', month => {
      expect(parseBudgetMonth(month)).toBeNull();
      expect(() => budgetMonthDate(month)).toThrow(RangeError);
    });
});
