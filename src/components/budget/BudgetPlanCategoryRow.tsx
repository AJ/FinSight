'use client';

import { createElement } from 'react';
import { getCategoryDisplay, getCategoryIcon } from '@/components/transactions/CategoryBadge';
import { getCategoryGroup, groupStyles } from '@/lib/budget/categoryEligibility';
import { Currency } from '@/types';
import { X } from 'lucide-react';
import { wholeBudgetIssue } from '@/lib/budget/allocationMoney';
import { invalidBudgetText, WholeBudgetInput } from './WholeBudgetInput';

interface BudgetPlanCategoryRowProps {
  categoryId: string;
  amount: number;
  currency: Currency;
  invalidText?: string;
  onAmountChange: (categoryId: string, amount: number | string) => void;
  onRemove: (categoryId: string) => void;
}

export function BudgetPlanCategoryRow({
  categoryId,
  amount,
  currency,
  invalidText,
  onAmountChange,
  onRemove,
}: BudgetPlanCategoryRowProps) {
  const display = getCategoryDisplay(categoryId);
  const group = getCategoryGroup(categoryId);
  const issue = invalidText ? invalidBudgetText(invalidText) : wholeBudgetIssue(amount, currency);
  const errorId = `budget-allocation-${categoryId}-error`;

  return (
    <div className="group @container border-b border-border/40 px-4 py-3 hover:bg-muted/20 focus-within:bg-muted/20">
      <div data-slot="budget-category-controls" className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 @min-[26rem]:grid-cols-[minmax(0,1fr)_8rem_auto]">
        {/* Left: icon + name + group pill as flex group */}
        <div className="flex flex-wrap items-center gap-2">
          <div
            className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0"
            style={{ background: `${display.color}12`, color: display.color }}
          >
            {createElement(getCategoryIcon(categoryId), { className: 'h-4 w-4' })}
          </div>
          <span className="font-medium text-sm break-words">{display.name}</span>
          {group && (
            <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium whitespace-nowrap ${groupStyles[group]}`}>
              {group}
            </span>
          )}
        </div>

        <div className="relative col-span-2 row-start-2 @min-[26rem]:col-span-1 @min-[26rem]:col-start-2 @min-[26rem]:row-start-1">
          <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-xs text-muted-foreground pointer-events-none">
            {currency.symbol}
          </span>
          <WholeBudgetInput
            aria-label={`Budget for ${display.name}`}
            aria-invalid={!!issue}
            aria-describedby={issue ? errorId : undefined}
            value={invalidText ?? amount}
            onValueChange={value => onAmountChange(categoryId, value)}
            placeholder="0"
            className="w-full bg-background border border-input rounded-md pl-7 pr-2 py-1.5 text-sm text-right focus:outline-none focus:ring-1 focus:ring-ring"
          />
        </div>
        <button
          type="button"
          aria-label={`Remove ${display.name}`}
          onClick={() => onRemove(categoryId)}
          className="col-start-2 row-start-1 flex h-9 w-9 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [@media(hover:hover)_and_(pointer:fine)]:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 @min-[26rem]:col-start-3"
        >
          <X aria-hidden="true" className="h-4 w-4" />
        </button>
        {issue && <p id={errorId} role="alert" className="col-span-2 text-center text-sm leading-5 text-destructive @min-[26rem]:col-span-1 @min-[26rem]:col-start-2">
          {issue}
        </p>}
      </div>
    </div>
  );
}
