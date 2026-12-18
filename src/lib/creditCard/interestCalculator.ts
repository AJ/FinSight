import type { PayoffResult } from '@/types/creditCard';
import { decimalParts } from '@/lib/decimalParts';
import { MONTHS_IN_YEAR } from './constants';

const MAX_MONTHS = 600;

/** Saved amounts must already fit the currency. Only calculated interest is rounded.
 * Reading the decimal representation avoids rejecting valid amounts such as 0.29
 * whose binary product with 100 is slightly less than 29. */
export function repaymentUnits(amount: number, digits: number): number | 'unsupported_precision' | 'invalid_input' {
  if (!Number.isFinite(amount) || amount < 0 || !Number.isInteger(digits) || digits < 0 || digits > 4) {
    return 'invalid_input';
  }
  const { coefficient, exponent } = decimalParts(amount);
  const power = exponent + digits;
  if (power < 0) return 'unsupported_precision';
  const units = Number(coefficient * BigInt(10) ** BigInt(power));
  return Number.isSafeInteger(units) && units / 10 ** digits === amount ? units : 'invalid_input';
}

/** Prepare an exact monthly interest calculation for a validated non-negative APR. */
export function monthlyInterestForApr(apr: number): (balanceInMinorUnits: number) => number {
  if (apr === 0) return () => 0;
  const { coefficient, exponent } = decimalParts(apr);
  const numerator = coefficient * BigInt(10) ** BigInt(Math.max(0, exponent));
  const denominator = BigInt(MONTHS_IN_YEAR) * BigInt(10) ** BigInt(Math.max(0, -exponent));
  // The denominator is even. Adding its exact half before integer division rounds ties up.
  const half = denominator / BigInt(2);
  return balanceInMinorUnits => Number((BigInt(balanceInMinorUnits) * numerator + half) / denominator);
}

/** Hypothetical fixed monthly payments; no new spending/fees, unchanged APR. */
export function calculateFixedPayoff(balance: number, apr: number, monthlyPayment: number,
  decimalPlaces = 2): PayoffResult {
  let remaining = repaymentUnits(balance, decimalPlaces);
  const payment = repaymentUnits(monthlyPayment, decimalPlaces);
  if (typeof remaining !== 'number' || typeof payment !== 'number' || !Number.isFinite(apr) || apr < 0) {
    return { status: 'invalid_input', months: null, totalInterest: null, totalPaid: null };
  }
  const scale = 10 ** decimalPlaces;
  const monthlyInterest = monthlyInterestForApr(apr);
  let totalInterest = 0;
  let totalPaid = 0;
  let months = 0;
  while (remaining > 0 && months < MAX_MONTHS) {
    const interest = monthlyInterest(remaining);
    if (!Number.isSafeInteger(remaining + interest) || !Number.isSafeInteger(totalInterest + interest)) {
      return { status: 'invalid_input', months: null, totalInterest: null, totalPaid: null };
    }
    if (payment <= interest) return { status: 'not_repaying', months: null, totalInterest: null, totalPaid: null };
    const paid = Math.min(payment, remaining + interest);
    remaining += interest - paid;
    totalInterest += interest;
    totalPaid += paid;
    if (!Number.isSafeInteger(totalPaid)) return { status: 'invalid_input', months: null, totalInterest: null, totalPaid: null };
    months++;
  }
  return remaining > 0 ? { status: 'horizon_exceeded', months: null, totalInterest: null, totalPaid: null }
    : { status: 'paid_off', months, totalInterest: totalInterest / scale, totalPaid: totalPaid / scale };
}
