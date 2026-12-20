import { describe, expect, it } from 'vitest';
import { prepareOriginalCurrencyBreakdown } from '@/lib/creditCard/originalCurrencyBreakdown';
import { getCurrencyByCode } from '@/lib/parsers/currencyDetector';
import { makeCategory, makeTransaction } from '@tests/unit/factories';
import { SourceType } from '@/types';

const base = getCurrencyByCode('INR')!;
function row(amount: number, originalAmount?: number, originalCurrency = 'USD', subtype = 'purchase') {
  return makeTransaction({ date: '2025-12-01', sourceType: SourceType.CreditCard,
    currency: base, localCurrency: 'INR', isInternationalTransaction: true, originalCurrency,
    amount, originalAmount, transactionSubType: subtype,
    category: makeCategory(subtype === 'rewards' ? 'cashback' : subtype === 'debt' ? 'cc_bill_payment' : 'other'),
    type: ['refund', 'rewards', 'debt'].includes(subtype) ? 'credit' : 'debit' });
}

describe('original currency breakdown uses recorded units and central roles', () => {
  it('separates currencies and offsets refunds in original and billed units without mutating rows', () => {
    const rows = [row(850, 10), row(170, -2, 'USD', 'refund'), row(900, 10, 'EUR')];
    const before = JSON.stringify(rows);
    const data = prepareOriginalCurrencyBreakdown(rows, base);
    expect(data.groups.map(g => [g.key, g.original.value, g.billedAmount, g.transactionCount]))
      .toEqual([['EUR', 10, 900, 1], ['USD', 8, 680, 2]]);
    expect(data.billedAmount).toBe(1580);
    expect(JSON.stringify(rows)).toBe(before);
  });
  it('cancels billed paise and original fils independently without a residual amount', () => {
    const rows = [row(0.1, 0.001, 'KWD'), row(0.2, 0.009, 'KWD'), row(0.3, 0.01, 'KWD', 'refund')];
    for (const order of [rows, [...rows].reverse()]) {
      const data = prepareOriginalCurrencyBreakdown(order, base);
      expect(data.billedAmount).toBe(0);
      expect(data.groups).toMatchObject([{ key: 'KWD', original: { value: 0 }, billedAmount: 0 }]);
    }
  });
  it('never substitutes the billed amount for an unknown original amount', () => {
    const known = row(850, 10), missing = row(852.58);
    const [group] = prepareOriginalCurrencyBreakdown([known, missing], base).groups;
    expect(group.original).toMatchObject({ value: 10, knownCount: 1, totalCount: 2, missingIds: [missing.id] });
    expect(group.billedAmount).toBe(1702.58);
    expect(prepareOriginalCurrencyBreakdown([missing], base).groups[0].original.value).toBeNull();
  });
  it('keeps zero original amounts and treats invalid original amounts as unknown coverage', () => {
    const invalid = row(850, Infinity);
    const [group] = prepareOriginalCurrencyBreakdown([row(0, 0), invalid], base).groups;
    expect(group.original).toMatchObject({ value: 0, knownCount: 1, totalCount: 2 });
    expect(group.original.missingIds).toEqual([invalid.id]);
  });
  it('retains unknown original currencies in a separate group without guessing base units', () => {
    const rows = [row(100, 2, '').cloneWith({ originalCurrency: undefined }), row(200, 3).cloneWith({
      originalCurrency: { code: 'US', symbol: '$', name: 'Malformed fixture' } })];
    const [group] = prepareOriginalCurrencyBreakdown(rows, base).groups;
    expect(group.currency).toBeNull();
    expect(group.original.value).toBeNull();
    expect(group.billedAmount).toBe(300);
    expect(group.transactionCount).toBe(2);
  });
  it('excludes domestic, bank, payment, adjustment and unallocated cashback rows', () => {
    const rows = [row(100, 1), row(999, 9).cloneWith({ isInternational: false }),
      row(999, 9).cloneWith({ sourceType: SourceType.Bank }), row(999, 9, 'USD', 'debt'),
      row(999, 9, 'USD', 'adjustment'), row(999, 9, 'USD', 'rewards')];
    const data = prepareOriginalCurrencyBreakdown(rows, base);
    expect(data.transactionCount).toBe(1);
    expect(data.billedAmount).toBe(100);
    expect(data.groups[0].original.value).toBe(1);
  });
  it('retains refund-only and exactly cancelled spending groups', () => {
    const data = prepareOriginalCurrencyBreakdown([row(200, 2), row(200, 2, 'USD', 'refund'),
      row(300, 3, 'EUR', 'refund')], base);
    expect(data.groups.map(g => [g.key, g.original.value, g.billedAmount])).toEqual([['EUR', -3, -300], ['USD', 0, 0]]);
    expect(data.billedAmount).toBe(-300);
  });
  it('blocks incompatible billed totals but preserves usable original and separate billed groups', () => {
    const rows = [row(850, 10), row(12, 10, 'EUR').cloneWith({ localCurrency: getCurrencyByCode('USD') })];
    const data = prepareOriginalCurrencyBreakdown(rows, base);
    expect(data.billedReadiness.status).toBe('blocked');
    expect(data.billedAmount).toBeNull();
    expect(data.groups.map(g => [g.key, g.original.value, g.billedReadiness.status])).toEqual([['EUR', 10, 'ready'], ['USD', 10, 'ready']]);
    const mixedGroup = prepareOriginalCurrencyBreakdown([rows[0], rows[1].cloneWith({ originalCurrency: getCurrencyByCode('USD') })], base).groups[0];
    expect(mixedGroup.billedAmount).toBeNull();
    expect(mixedGroup.original.value).toBe(20);
  });
  it('uses configured base for missing billed units, not for missing original units', () => {
    const missing = row(100, 10);
    Object.defineProperty(missing, 'localCurrency', { value: undefined });
    const data = prepareOriginalCurrencyBreakdown([missing], getCurrencyByCode('EUR')!);
    expect(data.billedReadiness).toMatchObject({ status: 'ready', currency: { code: 'EUR' } });
    expect(data.groups[0].currency?.code).toBe('USD');
  });
  it('returns an empty result without making an original-currency total', () => {
    expect(prepareOriginalCurrencyBreakdown([], base)).toMatchObject({ groups: [], billedAmount: 0, transactionCount: 0 });
    expect('originalTotal' in prepareOriginalCurrencyBreakdown([row(100, 1)], base)).toBe(false);
  });
});
