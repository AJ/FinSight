import { BudgetPeriod } from '@/types';

export interface CarryForwardInput {
  month: string;
  periods: Record<string, BudgetPeriod>;
}

export interface CarryForwardResult {
  income: number;
  allocations: Record<string, number>;
  hidden: string[];
}

export function findCarryForwardState(input: CarryForwardInput): CarryForwardResult {
  const { month, periods } = input;

  const existing = periods[month];
  if (existing) {
    return {
      income: existing.income ?? 0,
      allocations: Object.fromEntries(existing.allocations.map(a => [a.categoryId, a.amount])),
      hidden: [...existing.hiddenCategories],
    };
  }

  const previousMonths = Object.keys(periods)
    .filter(m => m < month)
    .sort()
    .reverse();

  for (const prevMonth of previousMonths) {
    const prevPeriod = periods[prevMonth];
    if (prevPeriod) {
      return {
        income: 0,
        allocations: Object.fromEntries(prevPeriod.allocations.map(a => [a.categoryId, a.amount])),
        hidden: [...prevPeriod.hiddenCategories],
      };
    }
  }

  return { income: 0, allocations: {}, hidden: [] };
}

export function isBudgetDirty(draft: CarryForwardResult, initial: CarryForwardResult): boolean {
  const initialCategories = Object.keys(initial.allocations);
  return draft.income !== initial.income
    || Object.keys(draft.allocations).length !== initialCategories.length
    || initialCategories.some(id => draft.allocations[id] !== initial.allocations[id])
    || draft.hidden.length !== initial.hidden.length
    || initial.hidden.some(id => !draft.hidden.includes(id));
}

export interface SaveValidationInput {
  isDirty: boolean;
  isOverAllocated: boolean;
  income: number;
  hasCategories: boolean;
}

export function getSaveDisabledReason(input: SaveValidationInput): string {
  const { isDirty, isOverAllocated, income, hasCategories } = input;
  if (!isDirty) return 'No changes to save';
  if (isOverAllocated) return 'Over-allocated — reduce category amounts to fit within budget';
  if (income === 0) return 'Set a total budget first';
  if (!hasCategories) return 'Add at least one category';
  return '';
}
