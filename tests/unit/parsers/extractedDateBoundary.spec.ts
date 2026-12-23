import { describe, expect, it, vi } from 'vitest';
import { validateTransactions } from '@/lib/verification/validationEngine';
import { Transaction } from '@/models/Transaction';
import { SourceType } from '@/models/SourceType';
import * as dateParser from '@/lib/parsers/dateParser';

const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const row = (date: string) => ({ date, description: 'Shop', amount: 100, type: 'debit' as const });

describe('A-04 date validation to transaction creation', () => {
  it.each([
    ['02/09/2025', 2025, 8, 2], ['20/09/2025', 2025, 8, 20],
    ['09/20/2025', 2025, 8, 20], ['2025-09-02', 2025, 8, 2],
    ['2 September 2025', 2025, 8, 2], ['02/09/2025 11:18:42', 2025, 8, 2],
    ['29/02/2024', 2024, 1, 29],
  ] as const)('preserves the calendar date of %s', (text, year, month, day) => {
    const raw = row(text);
    const validation = validateTransactions({ transactions: [raw] });
    expect(validation.valid).toBe(true);
    expect(validation.datedTransactions).toHaveLength(1);
    const checked = validation.datedTransactions[0];
    expect(checked.transaction).toBe(raw);
    expect(raw.date).toBe(text); // Original evidence is not rewritten or decorated.
    const tx = Transaction.fromExtracted(checked.transaction, INR, SourceType.CreditCard, checked.date);
    expect([tx.date.getFullYear(), tx.date.getMonth(), tx.date.getDate()]).toEqual([year, month, day]);
    expect(tx.date.getTime()).toBe(checked.date.getTime());
    expect(tx.date).not.toBe(checked.date); // Later mutation of the evidence cannot change the transaction.
    checked.date.setFullYear(2000);
    expect(tx.date.getFullYear()).toBe(year);
  });

  it('does not parse again when the validated date is supplied', () => {
    const spy = vi.spyOn(dateParser, 'parseDate');
    try {
      const validation = validateTransactions({ transactions: [row('02/09/2025')] });
      expect(spy).toHaveBeenCalledTimes(1);
      const checked = validation.datedTransactions[0];
      Transaction.fromExtracted(checked.transaction, INR, SourceType.Bank, checked.date);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); }
  });

  it('preserves an explicitly validated month-first interpretation instead of applying the default again', () => {
    const parsed = dateParser.parseDate('02/09/2025', 'MDY')!;
    const tx = Transaction.fromExtracted(row('02/09/2025'), INR, SourceType.Bank, parsed);
    expect([tx.date.getFullYear(), tx.date.getMonth(), tx.date.getDate()]).toEqual([2025, 1, 9]);
  });

  it.each(['2025-09-02T23:30:00-04:00', '2025-09-02T12:30:00Z'])(
    'preserves the instant of an explicit timestamp %s', text => {
      const checked = validateTransactions({ transactions: [row(text)] }).datedTransactions[0];
      const tx = Transaction.fromExtracted(checked.transaction, INR, SourceType.Bank, checked.date);
      expect(tx.date.getTime()).toBe(new Date(text).getTime());
    });

  it.each(['not-a-date', '31/02/2025', '29/02/2025', '2025-13-01', '2025-02-30T00:00:00Z'])(
    'rejects %s in validation and direct model calls', text => {
      const checked = validateTransactions({ transactions: [row(text)] });
      expect(checked.valid).toBe(false);
      expect(checked.errors[0]).toContain('date');
      expect(checked.datedTransactions).toEqual([]);
      expect(checked.data?.transactions).toEqual([]);
      expect(() => Transaction.fromExtracted(row(text), INR, SourceType.Bank)).toThrow('supported, valid date');
    });

  it('pairs each retained row with its own date after failures and noise rows are removed', () => {
    const valid = row('20/09/2025');
    const checked = validateTransactions({ transactions: [row('bad'), { ...row('01/09/2025'), description: 'Opening balance' }, valid] });
    expect(checked.valid).toBe(false);
    expect(checked.data?.transactions).toEqual([valid]);
    expect(checked.datedTransactions.map(item => [item.transaction, item.date.getDate()])).toEqual([[valid, 20]]);
  });

  it('uses the same app parser for direct model callers, and rejects an invalid supplied Date', () => {
    const tx = Transaction.fromExtracted(row('02/09/2025'), INR, SourceType.Bank);
    expect([tx.date.getMonth(), tx.date.getDate()]).toEqual([8, 2]);
    expect(() => Transaction.fromExtracted(row('2025-09-02'), INR, SourceType.Bank, new Date(NaN)))
      .toThrow('supported, valid date');
  });
});
