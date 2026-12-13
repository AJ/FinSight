import { describe, expect, it } from 'vitest';
import { isKnownAmount, sumKnownAmounts } from '@/lib/statements/amountCoverage';

describe('statement amount coverage', () => {
  it('distinguishes no observations, all unknown, and a reported zero', () => {
    expect(sumKnownAmounts([])).toEqual({ value: 0, knownCount: 0, totalCount: 0, missingIds: [] });
    expect(sumKnownAmounts([{ id: 'unknown', amount: null }])).toEqual({ value: null, knownCount: 0, totalCount: 1, missingIds: ['unknown'] });
    expect(sumKnownAmounts([{ id: 'zero', amount: 0 }])).toEqual({ value: 0, knownCount: 1, totalCount: 1, missingIds: [] });
  });
  it('returns only a known subtotal and identifies every omitted observation', () => {
    expect(sumKnownAmounts([{ id: 'a', amount: 1200 }, { id: 'b', amount: null },
      { id: 'c', amount: undefined }, { id: 'd', amount: -100 }])).toEqual({
      value: 1100, knownCount: 2, totalCount: 4, missingIds: ['b', 'c'],
    });
  });
  it.each([null, undefined, NaN, Infinity, -Infinity])('rejects non-finite or absent amount %s', amount => {
    expect(isKnownAmount(amount)).toBe(false);
    expect(sumKnownAmounts([{ id: 'invalid', amount }]).value).toBeNull();
  });
});
