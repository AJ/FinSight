'use client';

import { useState, useMemo } from 'react';
import { Currency, Transaction } from '@/types';
import { computeAllocationSummary } from '@/lib/budget/progressCalculation';
import { getSaveDisabledReason } from '@/lib/budget/carryForward';
import type { TemplateId } from '@/lib/budget/templateApply';
import { prepareAllocationHistory, type AllocationHistory } from '@/lib/budget/allocationHistory';
import { BudgetHistoryError } from '@/lib/budget/historyMoney';
import { budgetSuggestionLabel, type BudgetSuggestion } from '@/lib/budget/suggestion';
import { getCategoryDisplay } from '@/components/transactions/CategoryBadge';
import { BudgetPlanCategoryRow } from './BudgetPlanCategoryRow';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { formatCurrency } from '@/lib/currencyFormatter';
import { wholeBudgetIssue, wholeBudgetDraftIssue } from '@/lib/budget/allocationMoney';
import { invalidBudgetText, WholeBudgetInput } from './WholeBudgetInput';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Wand2, LayoutTemplate, Plus, Grid3X3, CircleAlert, TriangleAlert, Info } from 'lucide-react';

interface BudgetPlanViewProps {
  month: string;
  income: number;
  allocations: Record<string, number>;
  visibleCategoryIds: string[];
  hiddenCategoryIds: string[];
  currency: Currency;
  transactions: Transaction[];
  isDirty: boolean;
  invalidText?: Record<string, string>;
  suggestion: BudgetSuggestion | null;
  suggestionIssue?: string;
  onIncomeChange: (amount: number | string) => void;
  onAllocationChange: (categoryId: string, amount: number | string) => void;
  onRemoveCategory: (categoryId: string) => void;
  onAddCategory: (categoryId: string) => void;
  onAutoFill: (history: AllocationHistory) => void;
  onApplyTemplate: (template: TemplateId, history: AllocationHistory) => void;
  onReset: () => void;
  onSave: () => void;
}

export function BudgetPlanView({
  month,
  income,
  allocations,
  visibleCategoryIds,
  hiddenCategoryIds,
  currency,
  transactions,
  isDirty,
  invalidText = {},
  suggestion,
  suggestionIssue,
  onIncomeChange,
  onAllocationChange,
  onRemoveCategory,
  onAddCategory,
  onAutoFill,
  onApplyTemplate,
  onReset,
  onSave,
}: BudgetPlanViewProps) {
  const history = useMemo(() => prepareAllocationHistory(transactions, month, currency),
    [transactions, month, currency]);
  const historyIssue = history instanceof BudgetHistoryError;
  const hasSpendingHistory = !historyIssue && Object.values(history.forecasts).some(value => value > 0);
  const historyWarning = !historyIssue && (!hasSpendingHistory || history.observedMonths.length < 3);
  const exclusion = !historyIssue && history.exclusionNotice
    ? `Budget history for ${history.windowLabel} includes only activity billed in ${currency.code}. ${history.exclusionNotice}`
    : '';
  const historyNotice = historyIssue
    ? `${history.message} Auto-fill is unavailable; templates use their default categories. Manual allocations remain available.`
    : history.rowCount === 0
      ? `Auto-fill unavailable: no recorded budget activity${exclusion ? ` billed in ${currency.code}` : ''} in ${history.windowLabel}, the three months before this budget. Templates and manual allocations are available.`
      : !hasSpendingHistory
        ? `Auto-fill unavailable: history in ${history.windowLabel} has no positive budget activity after refunds. Templates and manual allocations are available.`
        : `Auto-fill uses ${history.rowCount} budget activity ${history.rowCount === 1 ? 'record' : 'records'} from ${history.observedLabel}, within ${history.windowLabel}. Based only on imported records; missing months are not treated as zero activity. This budget month is excluded.`;

  const { totalAllocated, unallocated, allocPct, validationIssue, isOverAllocated } = useMemo(
    () => computeAllocationSummary(income, allocations, currency), [income, allocations, currency]);
  const budgetIssue = invalidText.total ? invalidBudgetText(invalidText.total) : wholeBudgetIssue(income, currency);
  const hasInvalidText = Object.keys(invalidText).length > 0;
  const draftIssue = hasInvalidText ? 'Correct the highlighted amounts before saving.'
    : wholeBudgetDraftIssue(income, allocations, currency) ?? validationIssue;
  const suggestedWhole = suggestion ? Math.round(suggestion.amount) : 0;

  const [pendingRemove, setPendingRemove] = useState<string | null>(null);

  const pendingRemoveName = pendingRemove
    ? getCategoryDisplay(pendingRemove).name
    : '';
  const pendingRemoveAmount = pendingRemove ? allocations[pendingRemove] ?? 0 : 0;

  const handleRemove = (categoryId: string) => {
    const amount = allocations[categoryId] ?? 0;
    if (amount > 0 || invalidText[categoryId]) {
      setPendingRemove(categoryId);
    } else {
      onRemoveCategory(categoryId);
    }
  };

  const confirmRemove = () => {
    if (pendingRemove) {
      onRemoveCategory(pendingRemove);
      setPendingRemove(null);
    }
  };

  const hasCategories = visibleCategoryIds.length > 0;

  const canSave = isDirty && !draftIssue && !isOverAllocated && income > 0 && hasCategories;
  const saveDisabledReason = draftIssue ?? getSaveDisabledReason({ isDirty, isOverAllocated, income, hasCategories });

  const canApplyTemplate = income > 0 && !budgetIssue && !hasInvalidText;
  const canAutoFill = canApplyTemplate && hasSpendingHistory;
  const historyHelp = [exclusion, hasInvalidText ? 'Correct the highlighted amounts to use Auto-fill or templates.'
    : canApplyTemplate ? historyNotice : `${historyNotice} Enter a valid positive total budget to use Auto-fill or templates.`].filter(Boolean).join(' ');
  const HistoryIcon = historyIssue ? CircleAlert : historyWarning || !canApplyTemplate ? TriangleAlert : Info;

  return (
    <div className="space-y-5">
      {exclusion && <p role="status" className="text-sm text-warning">{exclusion}</p>}
      {suggestionIssue && <p role="status" className="text-sm text-muted-foreground">{suggestionIssue} You can enter a budget manually.</p>}
      {/* Suggestions are applied only on request; history must not overwrite a draft. */}
      <div className="bg-card border-l-4 border-l-primary border border-border rounded-lg px-5 py-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <label htmlFor="monthly-budget" className="flex min-h-11 items-center text-sm text-muted-foreground shrink-0">Total Budget</label>
          <div data-slot="budget-total-controls" className="grid min-w-0 max-w-full grid-cols-[minmax(0,1fr)] items-center gap-x-3 gap-y-2 sm:grid-cols-[11rem_minmax(0,auto)]">
            <div className="relative flex min-h-11 w-44 max-w-full items-center">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground pointer-events-none">
                {currency.symbol}
              </span>
              <WholeBudgetInput
                id="monthly-budget"
                aria-invalid={!!budgetIssue}
                aria-describedby={budgetIssue ? 'monthly-budget-error' : undefined}
                value={invalidText.total ?? income}
                onValueChange={onIncomeChange}
                placeholder="0"
                className="w-full bg-background border border-input rounded-md pl-8 pr-3 py-1.5 text-sm font-semibold text-right focus:outline-none focus:ring-1 focus:ring-ring"
              />
            </div>
            {suggestion && suggestedWhole > 0 && (
              <Button
                variant="outline"
                onClick={() => onIncomeChange(suggestedWhole)}
                className={`col-start-1 h-auto min-h-11 whitespace-normal break-words sm:col-start-2 sm:row-start-1 ${budgetIssue ? 'row-start-3' : 'row-start-2'}`}
              >
                Use suggested {formatCurrency(suggestedWhole, currency, false)}
              </Button>
            )}
            {budgetIssue && <p id="monthly-budget-error" role="alert" className="col-start-1 row-start-2 text-center text-sm leading-5 text-destructive">
              <span className="relative left-1/2 block w-max max-w-48 -translate-x-1/2">{budgetIssue}</span>
            </p>}
          </div>
        </div>
        <p className="mt-2 text-sm text-muted-foreground">
          {suggestion
            ? `${budgetSuggestionLabel(suggestion)}${suggestedWhole <= 0 ? ' Enter a positive budget to plan activity.' : ' Review the suggestion or enter your own amount.'}`
            : 'Enter the amount you want to budget for this month.'}
        </p>
      </div>

      {/* Category Allocations */}
      <div>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-lg font-semibold">Category Allocations</h3>
          <div className="flex flex-wrap items-center justify-end gap-2">
              <TooltipProvider delayDuration={200}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span
                      className="inline-flex"
                      tabIndex={canAutoFill ? undefined : 0}
                      aria-label={canAutoFill ? undefined : 'Why Auto-fill is unavailable'}
                      aria-describedby={canAutoFill ? undefined : 'auto-fill-history'}
                    >
                      <Button
                        variant="default"
                        size="sm"
                        onClick={() => onAutoFill(history)}
                        disabled={!canAutoFill}
                        aria-describedby="auto-fill-history"
                      >
                        <Wand2 className="h-3.5 w-3.5 mr-1" />
                        Auto-fill
                      </Button>
                    </span>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" align="start" className={`max-w-sm ${historyIssue
                    ? 'text-destructive'
                    : historyWarning || !canApplyTemplate ? 'text-warning' : ''}`}>
                    <span className="flex items-start gap-2">
                      <HistoryIcon aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
                      <span>{historyHelp}</span>
                    </span>
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
              {/* Templates allocate the chosen budget, never inferred receipts. */}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!canApplyTemplate}
                    title={!canApplyTemplate ? (budgetIssue ?? (hasInvalidText ? draftIssue : 'Set a total budget first')) : ''}
                  >
                    <LayoutTemplate className="h-3.5 w-3.5 mr-1" />
                    Template
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onClick={() => onApplyTemplate('50/30/20', history)}>
                    50/30/20 (Needs/Wants/Saves)
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => onApplyTemplate('60/20/20', history)}>
                    60/20/20
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => onApplyTemplate('70/20/10', history)}>
                    70/20/10
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              {hiddenCategoryIds.length > 0 && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="outline" size="sm">
                      <Plus className="h-3.5 w-3.5 mr-1" />
                      Add
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {hiddenCategoryIds.map(catId => {
                      const display = getCategoryDisplay(catId);
                      return (
                        <DropdownMenuItem key={catId} onClick={() => onAddCategory(catId)}>
                          {display.name}
                        </DropdownMenuItem>
                      );
                    })}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
          </div>
        </div>
        <span id="auto-fill-history" className="sr-only">
          {historyHelp}
        </span>

        {/* Empty state */}
        {!hasCategories && (
          <div className="bg-card border border-border rounded-lg px-6 py-12 flex flex-col items-center justify-center">
            <div className="w-14 h-14 rounded-xl bg-muted/50 flex items-center justify-center mb-4">
              <Grid3X3 className="h-7 w-7 text-muted-foreground" />
            </div>
            <p className="text-sm font-medium mb-1">No categories yet</p>
            <p className="text-sm text-muted-foreground text-center">
              {!canApplyTemplate
                ? 'Enter a valid total budget to get started, or add categories manually.'
                : canAutoFill
                  ? 'Use Auto-fill, choose a template or add categories manually.'
                  : 'Choose a template or add categories manually.'}
            </p>
          </div>
        )}

        {/* Category table */}
        {hasCategories && (
          <div className="bg-card border border-border rounded-lg overflow-hidden">
            {visibleCategoryIds.map((catId) => (
              <BudgetPlanCategoryRow
                key={catId}
                categoryId={catId}
                amount={allocations[catId] ?? 0}
                currency={currency}
                invalidText={invalidText[catId]}
                onAmountChange={onAllocationChange}
                onRemove={handleRemove}
              />
            ))}
          </div>
        )}

        {/* Never display totals based on an earlier valid value during an invalid edit. */}
        {hasCategories && !hasInvalidText && !validationIssue && (
          <div className="mt-3 text-sm flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-muted-foreground">
              Allocated: <span className="text-foreground font-medium">{formatCurrency(totalAllocated, currency, false)}</span>
            </span>
            {income > 0 ? (
              <>
                <span className="text-muted-foreground">·</span>
                <span className="text-muted-foreground">{allocPct}% of budget</span>
                <span className="text-muted-foreground">·</span>
                {unallocated >= 0 ? (
                  <span className="text-primary font-medium">
                    +{formatCurrency(unallocated, currency, false)} unallocated
                  </span>
                ) : (
                  <span className="text-red-500 font-medium">
                    {formatCurrency(Math.abs(unallocated), currency, false)} over-allocated
                  </span>
                )}
              </>
            ) : (
              <>
                <span className="text-muted-foreground">·</span>
                <span className="text-red-400 font-medium">No Total Budget set</span>
              </>
            )}
          </div>
        )}
      </div>

      {/* Actions */}
      <div className="flex justify-between items-center pt-2">
        <Button
          variant="outline"
          size="sm"
          onClick={onReset}
          disabled={!isDirty}
        >
          Reset
        </Button>
        <Button
          size="sm"
          onClick={onSave}
          disabled={!canSave}
          title={saveDisabledReason}
        >
          Save
        </Button>
      </div>

      {/* Remove confirmation dialog */}
      <Dialog open={!!pendingRemove} onOpenChange={(open) => !open && setPendingRemove(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove category?</DialogTitle>
            <DialogDescription>
              {pendingRemove && invalidText[pendingRemove]
                ? `Remove ${pendingRemoveName} and discard the invalid amount?`
                : `${pendingRemoveName} has a ${formatCurrency(pendingRemoveAmount, currency, false)} allocation. Remove anyway?`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPendingRemove(null)}>Cancel</Button>
            <Button variant="destructive" onClick={confirmRemove}>Remove</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
