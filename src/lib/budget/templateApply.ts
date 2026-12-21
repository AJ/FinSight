import type { Currency } from '@/types';
import { BudgetHistoryError } from './historyMoney';
import { getBudgetableCategoryIds } from './categoryEligibility';
import { Category } from '@/models/Category';
import type { AllocationHistory } from './allocationHistory';
import { wholeBudgetAmount, splitBudgetUnits } from './allocationMoney';

export type TemplateId = '50/30/20' | '60/20/20' | '70/20/10';

const DEFAULT_NEEDS = ['housing', 'groceries', 'utilities', 'transportation'];
const DEFAULT_WANTS = ['dining', 'entertainment', 'shopping'];
const DEFAULT_SAVES = ['investment'];

const SPLITS: Record<TemplateId, [number, number, number]> = {
  '50/30/20': [0.50, 0.30, 0.20],
  '60/20/20': [0.60, 0.20, 0.20],
  '70/20/10': [0.70, 0.20, 0.10],
};

export interface TemplateApplyInput {
  history: AllocationHistory;
  template: TemplateId;
  localIncome: number;
  baseCurrency: Currency;
}

export interface TemplateApplyResult {
  historyIssue?: string;
  income: number;
  allocations: Record<string, number>;
  hidden: string[];
}

export function computeTemplateAllocation(input: TemplateApplyInput): TemplateApplyResult | null {
  const { template, localIncome, history } = input;
  const [needsPct, wantsPct, savesPct] = SPLITS[template];
  if (!Number.isFinite(localIncome) || localIncome <= 0) return null;
  const units = wholeBudgetAmount(localIncome, input.baseCurrency);

  const categoryIds = getBudgetableCategoryIds();
  const forecasts = history instanceof BudgetHistoryError ? {} : history.forecasts;
  const historyIssue = history instanceof BudgetHistoryError
    ? `${history.message} Template uses its default categories instead.`
    : history.exclusionNotice && !history.rowCount ? 'No eligible activity in the budget currency. Template uses its default categories.' : undefined;
  const hasHistory = Object.values(forecasts).some(v => v > 0);

  const needsCats = Category.getByGroup('needs').map(c => c.id);
  const wantsCats = Category.getByGroup('wants').map(c => c.id);
  const savesCats = Category.getByGroup('saves').map(c => c.id);

  const activeNeeds = hasHistory ? needsCats.filter(id => forecasts[id] > 0) : needsCats.filter(id => DEFAULT_NEEDS.includes(id));
  const activeWants = hasHistory ? wantsCats.filter(id => forecasts[id] > 0) : wantsCats.filter(id => DEFAULT_WANTS.includes(id));
  const activeSaves = hasHistory ? savesCats.filter(id => forecasts[id] > 0) : savesCats.filter(id => DEFAULT_SAVES.includes(id));

  // Reserve absent groups' shares rather than reallocating them to other groups.
  const groups = splitBudgetUnits(units, [['needs', needsPct], ['wants', wantsPct], ['saves', savesPct]]);
  const allocations: Record<string, number> = {};
  for (const [group, categories] of [['needs', activeNeeds], ['wants', activeWants], ['saves', activeSaves]] as const) {
    if (!categories.length) continue;
    const shares = splitBudgetUnits(groups[group], categories.map(id => [id, 1]));
    for (const [id, share] of Object.entries(shares)) allocations[id] = share;
  }

  const hidden = categoryIds.filter(id => !(id in allocations));

  return {
    ...(historyIssue ? { historyIssue } : {}),
    income: localIncome,
    allocations,
    hidden,
  };
}
