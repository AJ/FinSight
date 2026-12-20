import type { Currency } from '@/types';
import { getBudgetableCategoryIds } from './categoryEligibility';
import type { AllocationHistory } from './allocationHistory';
import { BudgetHistoryError } from './historyMoney';
import { wholeBudgetAmount, splitBudgetUnits, integerWeights } from './allocationMoney';

export interface AutoFillInput {
  history: AllocationHistory;
  localIncome: number;
  baseCurrency: Currency;
}

export interface AutoFillResult {
  income: number;
  allocations: Record<string, number>;
  hidden: string[];
}

export function computeAutoFill(input: AutoFillInput): AutoFillResult | null {
  const { localIncome, history } = input;
  if (!Number.isFinite(localIncome) || localIncome <= 0) return null;
  const units = wholeBudgetAmount(localIncome, input.baseCurrency);

  const categoryIds = getBudgetableCategoryIds();
  if (history instanceof BudgetHistoryError) throw history;
  const { forecasts } = history;
  const sorted = Object.entries(forecasts)
    .filter(([, v]) => v > 0)
    .sort(([, a], [, b]) => b - a);
  if (!sorted.length) return null;

  // Compare the exact ratio, including half-unit medians, before distributing.
  const weights = integerWeights(sorted);
  const total = weights.reduce((sum, weight) => sum + weight, BigInt(0));
  let cumulative = BigInt(0);
  const cutoff = weights.findIndex(weight => {
    cumulative += weight;
    return cumulative * BigInt(10) >= total * BigInt(9);
  });
  const allocations = splitBudgetUnits(units, sorted.slice(0, cutoff + 1));

  const hidden = categoryIds.filter(id => !(id in allocations));

  return {
    income: localIncome,
    allocations,
    hidden,
  };
}
