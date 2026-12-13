'use client';

import { useMemo } from 'react';
import { Pie } from 'react-chartjs-2';
import { Chart as ChartJS, ArcElement, Tooltip, Legend, TooltipItem } from 'chart.js';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Transaction, Category } from '@/types';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { formatCurrency } from '@/lib/currencyFormatter';
import { getCategoryById } from '@/lib/categorization/categories';
import { debugLog } from '@/lib/utils/debug';
import { buildCategorySpendingSummary, buildPieChartData } from './categoryPieChartData';
import { Info } from 'lucide-react';
import { Tooltip as HelpTooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { monetaryRows, transactionMoney, resolvedMoneyCurrency, SPENDING_ROLES, CATEGORY_SPENDING_ROLES, formatCheckedMoney } from '@/lib/analytics/monetaryPresentation';
import { MonetaryNotice } from '@/components/shared/MonetaryNotice';
import { spendingContributionOf } from '@/lib/analytics';

ChartJS.register(ArcElement, Tooltip, Legend);

interface CategoryPieChartProps {
  transactions: Transaction[];
}

function SpendingInfo({ label, children }: { label: string; children: string }) {
  return <TooltipProvider><HelpTooltip><TooltipTrigger asChild>
    <button type="button" aria-label={label} className="inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <Info className="size-4" aria-hidden="true" />
    </button>
  </TooltipTrigger><TooltipContent>{children}</TooltipContent></HelpTooltip></TooltipProvider>;
}

// Resolve a category id to its definition. Categories are a static registry
// (see categorization/categories.ts); there is no user-editable catalog, so the
// single source of truth is getCategoryById. An id that isn't registered (e.g. a
// stray value the LLM emitted) gets a neutral gray slice so it still renders.
function getCategoryInfo(categoryId: string): Category {
  const cat = getCategoryById(categoryId);
  if (cat) return cat;

  return new Category(
    categoryId,
    categoryId.charAt(0).toUpperCase() + categoryId.slice(1),
    false,        // budgetable
    [],           // keywords
    undefined,    // icon
    '#6b7280',    // color
  );
}

export function CategoryPieChart({ transactions }: CategoryPieChartProps) {
  const baseCurrency = useSettingsStore((state) => state.currency);
  const excludedDates = transactions.length - monetaryRows(transactions).length;
  const readiness = useMemo(() => transactionMoney(monetaryRows(transactions, SPENDING_ROLES), baseCurrency), [transactions, baseCurrency]);
  const categoryRows = useMemo(() => monetaryRows(transactions, CATEGORY_SPENDING_ROLES), [transactions]);
  const chartReadiness = useMemo(() => transactionMoney(categoryRows, baseCurrency), [categoryRows, baseCurrency]);
  const cashbackRows = useMemo(() => monetaryRows(transactions, ['cardCashback']), [transactions]);
  const cashbackMoney = useMemo(() => transactionMoney(cashbackRows, baseCurrency), [cashbackRows, baseCurrency]);
  const cashback = cashbackMoney.status === 'blocked' ? NaN : cashbackRows.reduce((sum, row) => sum + spendingContributionOf(row).cardCashback, 0);
  const currency = resolvedMoneyCurrency(chartReadiness, baseCurrency);
  const summary = useMemo(() => buildCategorySpendingSummary(readiness.status !== 'blocked' ? transactions
    : chartReadiness.status !== 'blocked' ? categoryRows : []), [transactions, readiness, chartReadiness, categoryRows]);
  const groups = useMemo(() => {
    if (chartReadiness.status !== 'blocked') return [];
    const buckets = new Map<string, Transaction[]>();
    for (const row of monetaryRows(transactions, CATEGORY_SPENDING_ROLES)) {
      const key = row.category?.id || 'uncategorized';
      buckets.set(key, [...(buckets.get(key) ?? []), row]);
    }
    return [...buckets].map(([key, rows]) => {
      const state = transactionMoney(rows, baseCurrency);
      const value = state.status === 'blocked' ? 0 : buildCategorySpendingSummary(rows).netSpending;
      return { key, state, text: formatCheckedMoney(value, state, baseCurrency) };
    });
  }, [transactions, chartReadiness, baseCurrency]);

  const chartData = useMemo(() => {
    const byCategory = summary.byCategory;

    debugLog({ file: 'components/dashboard/CategoryPieChart.tsx', method: 'CategoryPieChart', sensitive: true }, 'categoryChart', 'By category:', byCategory);

    const { labels, data, colors } = buildPieChartData(
      byCategory,
      getCategoryInfo,
    );

    debugLog({ file: 'components/dashboard/CategoryPieChart.tsx', method: 'CategoryPieChart', sensitive: true }, 'categoryChart', 'Labels:', labels);
    debugLog({ file: 'components/dashboard/CategoryPieChart.tsx', method: 'CategoryPieChart', sensitive: true }, 'categoryChart', 'Colors:', colors);

    return {
      labels,
      datasets: [
        {
          data,
          backgroundColor: colors,
          borderWidth: 1,
          borderColor: 'rgba(255, 255, 255, 0.8)',
        },
      ],
    };
  }, [summary]);

  const options = {
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: {
        position: 'right' as const,
        labels: {
          boxWidth: 12,
          padding: 10,
          font: {
            size: 11,
          },
        },
      },
      tooltip: {
        callbacks: {
          label: function (context: TooltipItem<'pie'>) {
            const label = context.label || '';
            const value = context.parsed || 0;
            // Extract just the category name (before the percentage)
            const categoryName = label.split(' (')[0];
            return `${categoryName}: ${formatCurrency(value, currency, false)}`;
          },
        },
      },
    },
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Spending by Category</CardTitle>
        <div className="flex items-center gap-1 text-sm text-muted-foreground">
          Category shares after refunds
          <SpendingInfo label="About category shares">Shares use positive category totals after their refunds, not bank Outflow or final net spending. Categories below zero and unallocated card cashback are reconciled below.</SpendingInfo>
        </div>
        {excludedDates > 0 && <p className="text-sm text-muted-foreground">{excludedDates} row{excludedDates === 1 ? '' : 's'} with invalid dates excluded.</p>}
      </CardHeader>
      <CardContent className="space-y-4">
        {chartReadiness.status === 'blocked' ? <>
          <MonetaryNotice readiness={chartReadiness} />
          <dl aria-label="Recorded category amounts" className="space-y-3">{groups.map(group => <div key={group.key} className="space-y-1">
            <div className="flex justify-between gap-4 text-sm"><dt>{getCategoryInfo(group.key).name}</dt><dd className="font-mono">{group.text}</dd></div>
            <MonetaryNotice readiness={group.state} />
          </div>)}</dl>
          {cashbackRows.length > 0 && <div className="flex justify-between gap-4 text-sm"><span>Card cashback deducted</span><span className="font-mono">{formatCheckedMoney(cashback, cashbackMoney, baseCurrency)}</span></div>}
          <MonetaryNotice readiness={cashbackMoney} />
          <div className="flex justify-between gap-4 border-t pt-3 text-sm font-semibold"><span>Net spending</span><span>Not available</span></div>
        </> : !summary.hasActivity && !cashbackRows.length ? <p className="py-8 text-sm text-muted-foreground">No recorded spending activity</p> : <>
          {chartData.datasets[0].data.length > 0 ? <div className="h-[300px]">
            <Pie data={chartData} options={options} />
          </div> : <p className="py-8 text-sm text-muted-foreground">No positive category spending</p>}
          <dl aria-label="Spending reconciliation" className="space-y-2 border-t pt-3 text-sm">
            <div className="flex justify-between gap-4"><dt className="text-muted-foreground">Categories shown in chart</dt><dd className="shrink-0 font-mono tabular-nums">{formatCurrency(summary.positiveTotal, currency)}</dd></div>
            {summary.negativeCategories.length > 0 && <div className="flex items-start justify-between gap-4">
              <dt className="min-w-0 flex-1"><details>
                <summary className="cursor-pointer rounded text-muted-foreground underline-offset-4 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">Refunds exceeding purchases</summary>
                <dl className="mt-2 space-y-1 border-l pl-3">{summary.negativeCategories.map(category => <div key={category.category} className="flex justify-between gap-3">
                  <dt>{getCategoryInfo(category.category).name}</dt><dd className="shrink-0 font-mono tabular-nums">{formatCurrency(category.amount, currency)}</dd>
                </div>)}</dl>
              </details></dt><dd className="shrink-0 font-mono tabular-nums">{formatCurrency(summary.categoryDeduction, currency)}</dd>
            </div>}
            {cashbackRows.length > 0 && <div className="flex items-center justify-between gap-4">
              <dt className="flex items-center gap-1 text-muted-foreground">Card cashback deducted
                <SpendingInfo label="About card cashback">Card cashback is deducted once from net spending and is not assigned to categories. Bank cashback is a bank receipt, not a spending deduction.</SpendingInfo>
              </dt><dd className="shrink-0 font-mono tabular-nums">{formatCheckedMoney(cashback, cashbackMoney, baseCurrency)}</dd>
            </div>}
            <div className="flex justify-between gap-4 border-t pt-3 font-semibold"><dt>Net spending</dt><dd className="shrink-0 font-mono tabular-nums">{formatCheckedMoney(summary.netSpending, readiness, baseCurrency)}</dd></div>
          </dl>
          <MonetaryNotice readiness={readiness} />
        </>}
      </CardContent>
    </Card>
  );
}
