import { describe, it, expect } from 'vitest';
import { calculateFixedPayoff } from '@/lib/creditCard/interestCalculator';
import { currencyDecimalPlaces } from '@/lib/currencyPrecision';
import { formatCurrency } from '@/lib/currencyFormatter';
import { getLocaleForCurrency } from '@/lib/parsers/currencyDetector';

describe('fixed-payment estimates', () => {
  it('reconciles a 13-month schedule at 40.8% APR including a smaller last payment', () => {
    // Independently amortized at 3.4% each month. Interest in paise:
    // 170000, 158780, 147179, 135183, 122779, 109953, 96692,
    // 82979, 68801, 54140, 38981, 23306, 7098. Last payment ₹2,158.71.
    expect(calculateFixedPayoff(50000, 0.408, 5000)).toEqual({
      status: 'paid_off', months: 13, totalInterest: 12158.71, totalPaid: 62158.71,
    });
  });

  it.each([[10.075, 2], [0.004, 2], [1.5, 0], [0.0001, 3]])(
    'rejects an amount of %s with only %i decimal places available', (amount, digits) => {
      const invalid = { status: 'invalid_input', months: null, totalPaid: null, totalInterest: null };
      expect(calculateFixedPayoff(amount, 0, 20, digits)).toEqual(invalid);
      expect(calculateFixedPayoff(20, 0, amount, digits)).toEqual(invalid);
    });

  it.each([-1, 1.5, 5, Infinity, NaN])('rejects invalid decimal places %s', digits => {
    expect(calculateFixedPayoff(10, 0, 5, digits).status).toBe('invalid_input');
  });

  it('rejects unsafe amounts, interest and cumulative payments', () => {
    const max = Number.MAX_SAFE_INTEGER;
    expect(calculateFixedPayoff(max, 0, 1).status).toBe('invalid_input');
    expect(calculateFixedPayoff(1, 0, max).status).toBe('invalid_input');
    expect(calculateFixedPayoff(10, Number.MAX_VALUE, 10).status).toBe('invalid_input');
    expect(calculateFixedPayoff(8e15, 1.2, 4e15, 0).status).toBe('invalid_input');
  });

  it('keeps valid decimal payments even when multiplication produces a floating-point remainder', () => {
    expect(calculateFixedPayoff(0.58, 0, 0.29)).toEqual({
      status: 'paid_off', months: 2, totalInterest: 0, totalPaid: 0.58,
    });
  });

  it.each([null, NaN, Infinity, -Infinity])('marks %s as unavailable in the payment display', amount => {
    expect(formatCurrency(amount, { code: 'INR', symbol: '₹', name: 'Indian Rupee' })).toBe('Not available');
  });

  it.each([0, 1, 2, 3, 4])('rounds monthly interest at the half-unit boundary with %i decimal places', digits => {
    const scale = 10 ** digits;
    // 1,250 minor units at 40.8% APR accrue exactly 42.5 minor units per month.
    for (const [apr, expectedInterest] of [[0.40799, 42], [0.408, 43], [0.40801, 43]]) {
      expect(calculateFixedPayoff(1250 / scale, apr, 1300 / scale, digits)).toEqual({
        status: 'paid_off', months: 1,
        totalInterest: expectedInterest / scale, totalPaid: (1250 + expectedInterest) / scale,
      });
    }
  });

  it('uses the exact decimal APR for rates expressed in scientific notation', () => {
    // 40,000,000 × 0.00000015 ÷ 12 = 0.5.
    expect(calculateFixedPayoff(40_000_000, 1.5e-7, 40_000_001, 0)).toEqual({
      status: 'paid_off', months: 1, totalInterest: 1, totalPaid: 40_000_001,
    });
  });

  it('calculates an exact selected payment beyond any former preset', () => {
    expect(calculateFixedPayoff(10000, 0, 3000)).toEqual({ status: 'paid_off', months: 4, totalInterest: 0, totalPaid: 10000 });
    expect(calculateFixedPayoff(1000, 0, 333.33)).toEqual({ status: 'paid_off', months: 4, totalInterest: 0, totalPaid: 1000 });
  });

  it('does not forgive or invent the payment of sub-unit balances', () => {
    expect(calculateFixedPayoff(0.25, 0, 0.1)).toEqual({ status: 'paid_off', months: 3, totalInterest: 0, totalPaid: 0.25 });
  });

  it('matches a hand-calculated monthly schedule', () => {
    // 100 at 12% APR, payment 60: month 1 interest 1, remaining 41;
    // month 2 interest 0.41, final payment 41.41.
    expect(calculateFixedPayoff(100, 0.12, 60)).toEqual({ status: 'paid_off', months: 2, totalInterest: 1.41, totalPaid: 101.41 });
  });

  it.each([0, 1, 3])('does not claim payoff when payment %s cannot exceed monthly interest', monthlyPayment => {
    expect(calculateFixedPayoff(100, 0.36, monthlyPayment)).toEqual({ status: 'not_repaying', months: null, totalInterest: null, totalPaid: null });
  });

  it('distinguishes an unfinished simulation from an actual 600-month payoff', () => {
    expect(calculateFixedPayoff(601, 0, 1)).toEqual({ status: 'horizon_exceeded', months: null, totalInterest: null, totalPaid: null });
    expect(calculateFixedPayoff(600, 0, 1)).toMatchObject({ status: 'paid_off', months: 600, totalPaid: 600 });
  });

  it.each([NaN, Infinity, -1])('rejects invalid monetary input %s without non-finite results', value => {
    expect(calculateFixedPayoff(value, 0.4, 100).status).toBe('invalid_input');
    expect(calculateFixedPayoff(100, value, 100).status).toBe('invalid_input');
    expect(calculateFixedPayoff(100, 0.4, value).status).toBe('invalid_input');
  });

  it('handles zero balances before trying to infer an unpaid obligation', () => {
    expect(calculateFixedPayoff(0, 0.4, 0)).toEqual({ status: 'paid_off', months: 0, totalInterest: 0, totalPaid: 0 });
  });

  it.each([['INR', 2], ['USD', 2], ['JPY', 0], ['BHD', 3], ['CLF', 4]] as const)('supports %s precision without rupee assumptions', (code, digits) => {
    expect(currencyDecimalPlaces(code)).toBe(digits);
    const step = 10 ** -digits;
    expect(calculateFixedPayoff(5 * step, 0, 2 * step, digits)).toMatchObject({ status: 'paid_off', months: 3, totalPaid: 5 * step });
  });

  it('preserves three fractional digits in the app-selected locale', () => {
    const expectedNumber = new Intl.NumberFormat(getLocaleForCurrency('BHD'), {
      minimumFractionDigits: 3, maximumFractionDigits: 3,
    }).format(1.234);
    expect(formatCurrency(1.234, { code: 'BHD', symbol: 'BD', name: 'Bahraini Dinar' })).toContain(expectedNumber);
  });
});
