import type { Currency } from '@/types';
import { currencyDecimalPlaces } from '@/lib/currencyPrecision';
import { decimalParts } from '@/lib/decimalParts';

export class BudgetAmountError extends Error {}

export function budgetUnits(amount: number, currency: Currency): number {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new BudgetAmountError('Enter a finite, non-negative amount.');
  }
  const digits = currencyDecimalPlaces(currency.code);
  const { coefficient, exponent } = decimalParts(amount);
  const power = exponent + digits;
  const divisor = BigInt(10) ** BigInt(Math.max(0, -power));
  if (coefficient % divisor !== BigInt(0)) {
    throw new BudgetAmountError(`${currency.code} amounts allow ${digits} decimal places. The entered amount was not rounded.`);
  }
  const units = power < 0 ? coefficient / divisor : coefficient * BigInt(10) ** BigInt(power);
  if (units > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new BudgetAmountError('This amount is too large to allocate accurately. Enter a smaller amount.');
  }
  return Number(units);
}

export function budgetAmount(units: number, currency: Currency): number {
  if (!Number.isSafeInteger(units)) throw new BudgetAmountError('The allocation total is too large to calculate accurately.');
  const amount = units / 10 ** currencyDecimalPlaces(currency.code);
  // Stored amounts are numbers: refuse an allocation that cannot survive conversion.
  if (budgetUnits(Math.abs(amount), currency) !== Math.abs(units)) {
    throw new BudgetAmountError('This amount is too large to allocate accurately. Enter a smaller amount.');
  }
  return amount;
}

/** Planning uses whole currency units; transaction/history arithmetic retains precision. */
export function wholeBudgetAmount(amount: number, currency: Currency): number {
  if (!Number.isFinite(amount)) throw new BudgetAmountError('Enter a valid amount.');
  if (amount < 0) throw new BudgetAmountError('Enter zero or a positive amount.');
  if (!Number.isInteger(amount)) throw new BudgetAmountError('Use whole numbers only.');
  if (!Number.isSafeInteger(amount)) throw new BudgetAmountError('This amount is too large.');
  budgetUnits(amount, currency);
  return amount;
}

export function wholeBudgetIssue(amount: number, currency: Currency): string | undefined {
  try { wholeBudgetAmount(amount, currency); } catch (error) {
    if (!(error instanceof BudgetAmountError)) throw error;
    return error.message;
  }
}

export function wholeBudgetDraftIssue(total: number, allocations: Record<string, number>, currency: Currency): string | undefined {
  for (const amount of [total, ...Object.values(allocations)]) {
    const issue = wholeBudgetIssue(amount, currency);
    if (issue) return issue;
  }
}

/** Put decimal weights on one scale for both category selection and division. */
export function integerWeights(weights: ReadonlyArray<readonly [string, number]>) {
  const parts = weights.map(([, weight]) => decimalParts(weight));
  const exponent = Math.min(...parts.map(part => part.exponent));
  return parts.map(part => part.coefficient * BigInt(10) ** BigInt(part.exponent - exponent));
}

/** Largest-remainder allocation; equal remainders follow the supplied stable order. */
export function splitBudgetUnits(total: number, weights: ReadonlyArray<readonly [string, number]>): Record<string, number> {
  if (!Number.isSafeInteger(total) || total < 0 || !weights.length ||
      new Set(weights.map(([id]) => id)).size !== weights.length ||
      weights.some(([, weight]) => !Number.isFinite(weight) || weight <= 0)) {
    throw new BudgetAmountError('Budget allocation needs a safe total and positive, finite activity weights.');
  }
  const integers = integerWeights(weights);
  const denominator = integers.reduce((sum, weight) => sum + weight, BigInt(0));
  const shares = weights.map(([id], index) => {
    const numerator = BigInt(total) * integers[index];
    return { id, index, units: Number(numerator / denominator), remainder: numerator % denominator };
  });
  let remaining = total - shares.reduce((sum, share) => sum + share.units, 0);
  const ordered = [...shares].sort((a, b) => a.remainder === b.remainder ? a.index - b.index
    : a.remainder > b.remainder ? -1 : 1);
  for (const share of ordered) {
    if (remaining === 0) break;
    share.units++;
    remaining--;
  }
  return Object.fromEntries(shares.map(share => [share.id, share.units]));
}
