'use client';

import { createElement, memo, useMemo } from 'react';
import { Currency } from '@/types';
import { formatCurrency } from '@/lib/currencyFormatter';
import { getCategoryDisplay, getCategoryIcon } from '@/components/transactions/CategoryBadge';
import { type SparklinePoint, computeSparklineSVGPoints, getSparklineColor } from '@/lib/budget/sparklineData';
import { getStatusDisplay, type ProgressEntry } from '@/lib/budget/progressCalculation';
import { cn } from '@/lib/utils';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { BUDGET_TABLE_COLUMNS } from './budgetTableLayout';

interface BudgetTableRowProps {
  progress: ProgressEntry;
  currency: Currency;
  sparkline: SparklinePoint[];
  exclusion?: string;
}

export const BudgetTableRow = memo(function BudgetTableRow({
  progress,
  currency,
  sparkline,
  exclusion,
}: BudgetTableRowProps) {
  const { categoryId, budgeted, spent, remaining, status } = progress;
  const display = getCategoryDisplay(categoryId);
  const config = getStatusDisplay(status);
  const { polyline, dots, zeroY } = useMemo(() => computeSparklineSVGPoints(sparkline), [sparkline]);

  const isOverBudget = status === 'over-budget';
  const sparklineColor = getSparklineColor(status);
  const isNotSet = status === 'not-set';

  return (
    <div
      className={cn(
        `grid ${BUDGET_TABLE_COLUMNS} items-center py-3.5 px-4 border-b border-border/40 hover:bg-muted/20 transition-colors text-sm`,
        isNotSet && 'opacity-60'
      )}
    >
      {/* Category */}
      <div className="flex items-center gap-2.5">
        <div
          className={cn(
            'w-8 h-8 rounded-lg flex items-center justify-center text-sm shrink-0',
            isNotSet && 'border border-dashed border-border'
          )}
          style={!isNotSet ? { background: `${display.color}15`, color: display.color } : {}}
        >
          {createElement(getCategoryIcon(categoryId), { className: 'h-4 w-4' })}
        </div>
        <span className="font-medium text-sm">{display.name}</span>
        {exclusion && (
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <button type="button" aria-label={`Excluded transactions for ${display.name}`} className="text-warning px-1">*</button>
              </TooltipTrigger>
              <TooltipContent>{exclusion}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        )}
      </div>

      {/* Budget */}
      <div className="text-center">
        {budgeted > 0 ? (
          <span>{formatCurrency(budgeted, currency, false)}</span>
        ) : (
          <span className="text-muted-foreground text-xs">—</span>
        )}
      </div>

      {/* Spent */}
      <div className={cn('text-center', isOverBudget && budgeted > 0 && 'text-red-400')}>
        {formatCurrency(spent, currency, true)}
      </div>

      {/* Remaining */}
      <div className={cn('text-center', remaining >= 0 ? 'text-green-500' : 'text-red-500')}>
        {budgeted > 0 ? (
          <>
            {remaining < 0 && <span className="text-xs">−</span>}
            {formatCurrency(Math.abs(remaining), currency, false)}
          </>
        ) : (
          <span className="text-muted-foreground">—</span>
        )}
      </div>

      {/* Sparkline */}
      <div>
        {!sparkline.length ? <span className="block text-center">—</span> :
        <svg width="100%" height="28" viewBox="0 0 100 28" preserveAspectRatio="none">
          <line x1="0" y1={zeroY} x2="100" y2={zeroY} stroke="currentColor" strokeOpacity="0.06" strokeWidth="0.5" />
          {isOverBudget && budgeted > 0 && (
            <line x1="0" y1="8" x2="100" y2="8" stroke="#ef4444" strokeWidth="0.5" strokeDasharray="3,3" opacity="0.25" />
          )}
          {sparkline.length > 1 && (
              <g>
                <polyline
                  fill="none"
                  stroke={sparklineColor}
                  strokeWidth="1.5"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  points={polyline}
                />
                {dots.map((pos, i) => (
                  <circle
                    key={i}
                    cx={pos.x}
                    cy={pos.y}
                    r={i === dots.length - 1 ? 2.5 : 1.5}
                    fill={sparklineColor}
                    opacity={i === dots.length - 1 ? 1 : 0.4}
                  />
                ))}
              </g>
          )}
        </svg>}
      </div>

      {/* Status */}
      <div className="text-center">
        <span className={`text-[11px] px-2 py-0.5 rounded-full font-medium ${config.className}`}>
          {config.label}
        </span>
      </div>
    </div>
  );
});
