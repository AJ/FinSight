import { describe, expect, it } from 'vitest';
import { parseCSV } from '@/lib/parsers/csvParser';
import { reviewSessionRepository } from '@/lib/review/reviewSessionRepository';
import { makeCsvFile } from '../factories';

const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };

describe('A-02 monetary import and review serialization boundary', () => {
  it.each(['9'.repeat(400), 'Infinity', '-Infinity', 'NaN'])(
    'rejects %s before JSON can turn it into a zero-valued transaction', async invalid => {
      const parsed = await parseCSV(makeCsvFile(`Date,Description,Amount\n2025-01-01,Valid,-100.25\n2025-01-02,Invalid,${invalid}`),
        { defaultCurrency: INR });
      expect(parsed.parsingErrors).toHaveLength(1);
      expect(parsed.transactions.map(t => [t.description, t.amount])).toEqual([['Valid', 100.25]]);
      reviewSessionRepository.save({ ...parsed, currency: INR });

      const serialized = JSON.parse(sessionStorage.getItem('review-session-v1')!);
      expect(serialized.transactions.map((t: { amount: unknown }) => t.amount)).toEqual([100.25]);
      const restored = reviewSessionRepository.load();
      expect(restored?.transactions.map(t => [t.description, t.amount])).toEqual([['Valid', 100.25]]);
    });

  it('keeps an explicitly billed currency through Review even when the base differs', async () => {
    const parsed = await parseCSV(makeCsvFile('Date,Description,Amount\n2025-01-01,Shop,-HK$125.25'),
      { defaultCurrency: INR });
    expect(parsed.parsingErrors).toEqual([]);
    expect(parsed.currency?.code).toBe('HKD');
    reviewSessionRepository.save({ ...parsed, currency: parsed.currency! });
    const restored = reviewSessionRepository.load();
    expect(restored?.currency.code).toBe('HKD');
    expect(restored?.transactions.map(t => [t.amount, t.type, t.localCurrency.code]))
      .toEqual([[125.25, 'debit', 'HKD']]);
  });

  it.each([0.01, 100.25, 1_000_000_000_000.25])(
    'preserves valid finite amount %s and the missing/zero balance distinction after reload', async amount => {
      const parsed = await parseCSV(makeCsvFile(`Date,Description,Amount,Balance\n2025-01-01,Zero balance,-${amount},0\n2025-01-02,Missing balance,-${amount},`),
        { defaultCurrency: INR });
      expect(parsed.parsingErrors).toEqual([]);
      reviewSessionRepository.save({ ...parsed, currency: INR });
      const restored = reviewSessionRepository.load();
      expect(restored?.transactions.map(t => [t.amount, t.balance])).toEqual([[amount, 0], [amount, undefined]]);
      expect(restored?.transactions.every(t => Number.isFinite(t.amount))).toBe(true);
    });
});
