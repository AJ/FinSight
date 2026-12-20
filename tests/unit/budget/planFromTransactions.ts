import type { Currency, Transaction } from '@/types';
import { prepareAllocationHistory } from '@/lib/budget/allocationHistory';
import { computeAutoFill } from '@/lib/budget/autoFill';
import { computeTemplateAllocation, type TemplateId } from '@/lib/budget/templateApply';

interface PlanInput {
  transactions: Transaction[];
  month: string;
  localIncome: number;
  baseCurrency: Currency;
}

// Run the same history preparation and allocation functions as the Plan page.
function prepare({ transactions, month, baseCurrency, localIncome }: PlanInput) {
  return { history: prepareAllocationHistory(transactions, month, baseCurrency), baseCurrency, localIncome };
}

export function autoFillFromTransactions(input: PlanInput) {
  return computeAutoFill(prepare(input));
}

export function templateFromTransactions(input: PlanInput & { template: TemplateId }) {
  return computeTemplateAllocation({ ...prepare(input), template: input.template });
}
