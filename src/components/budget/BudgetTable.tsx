'use client';

import type { Currency } from '@/types';
import type { ProgressEntry, computeBudgetProgress } from '@/lib/budget/progressCalculation';
import { exclusionText } from '@/lib/budget/historyMoney';
import { computeSparklineData } from '@/lib/budget/sparklineData';
import { budgetMonthDate } from '@/lib/budget/budgetMonth';
import { BudgetTableRow } from './BudgetTableRow';
import { Button } from '@/components/ui/button';
import { Pencil } from 'lucide-react';
import { BUDGET_TABLE_COLUMNS } from './budgetTableLayout';

interface BudgetTableProps {
  progress: ProgressEntry[];
  currency: Currency;
  history: ReturnType<typeof computeBudgetProgress>['history'];
  selectedMonth: string;
  hasBudget: boolean;
  onEditBudget: () => void;
}

export function BudgetTable({ progress, currency, history, selectedMonth, hasBudget, onEditBudget }: BudgetTableProps) {
  const date = budgetMonthDate(selectedMonth);
  const excluded = new Map<string, typeof history.excluded>();
  for (const row of history.excluded) {
    if (row.month !== selectedMonth) continue;
    const group = excluded.get(row.categoryId) ?? [];
    group.push(row);
    excluded.set(row.categoryId, group);
  }
  const action = hasBudget ? 'Edit budget' : 'Set up a budget';
  const visibleProgress = progress.filter(p => p.budgeted > 0 || p.spent !== 0);

  if (visibleProgress.length === 0) {
    return (
      <div className="bg-card border border-border rounded-lg py-12 text-center">
        <p className="text-sm text-muted-foreground mb-3">No net budget activity to show for this month.</p>
        <Button variant="outline" size="sm" onClick={onEditBudget}>
          {action}
        </Button>
      </div>
    );
  }

  return (
    <div className="bg-card border border-border rounded-lg overflow-hidden">
      <div className={`grid ${BUDGET_TABLE_COLUMNS} items-center py-2.5 px-4 text-[11px] text-muted-foreground uppercase tracking-wider border-b border-border`}>
        <span>Category</span>
        <span className="text-center">Budget</span>
        <span className="text-center">Used</span>
        <span className="text-center">Left</span>
        <span className="text-center">Trend</span>
        <span className="text-center">Status</span>
      </div>

      {visibleProgress.map((p) => (
        <BudgetTableRow
          key={p.categoryId}
          progress={p}
          currency={currency}
          sparkline={history.trendIssue ? [] : computeSparklineData(history, p.categoryId, 5, date)}
          exclusion={exclusionText(excluded.get(p.categoryId) ?? [])}
        />
      ))}

      <div className="flex justify-end pt-3 pb-3 px-4">
        <Button variant="outline" size="sm" onClick={onEditBudget}>
          <Pencil className="h-3 w-3 mr-1.5" />
          {action}
        </Button>
      </div>
    </div>
  );
}
