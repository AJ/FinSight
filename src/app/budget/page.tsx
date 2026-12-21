'use client';

import { Suspense, useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useBudgetStore } from '@/lib/store/budgetStore';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { BudgetMonthPicker } from '@/components/budget/BudgetMonthPicker';
import { BudgetSummaryCards } from '@/components/budget/BudgetSummaryCards';
import { BudgetTable } from '@/components/budget/BudgetTable';
import { BudgetPlanView } from '@/components/budget/BudgetPlanView';
import { BudgetEmptyState } from '@/components/budget/BudgetEmptyState';
import { BudgetInfoBanner } from '@/components/budget/BudgetInfoBanner';
import { BudgetHighlights } from '@/components/budget/BudgetHighlights';
import { getBudgetableCategoryIds, partitionCategories } from '@/lib/budget/categoryEligibility';
import { computeAutoFill } from '@/lib/budget/autoFill';
import type { AllocationHistory } from '@/lib/budget/allocationHistory';
import { computeTemplateAllocation, type TemplateId } from '@/lib/budget/templateApply';
import { computeAllocationSummary, computeSummaryTotals } from '@/lib/budget/progressCalculation';
import { findCarryForwardState, isBudgetDirty } from '@/lib/budget/carryForward';
import { suggestMonthlyBudget } from '@/lib/budget/suggestion';
import { BudgetHistoryError, exclusionText } from '@/lib/budget/historyMoney';
import { BudgetAmountError, wholeBudgetDraftIssue } from '@/lib/budget/allocationMoney';
import { parseBudgetMonth } from '@/lib/budget/budgetMonth';
import { startOfMonth } from 'date-fns';
import { monthKey } from '@/lib/dateFormatter';
import { cn } from '@/lib/utils';
import { APP_HISTORY_REQUEST, APP_NAVIGATION_REQUEST } from '@/lib/utils/appNavigation';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog';

type BudgetTab = 'track' | 'plan';
type BudgetLocation = { tab: BudgetTab; month: string };
type PendingTransition = { href: string; source: 'control' | 'history' };

function budgetUrl(location: BudgetLocation): string {
  return `/budget?tab=${location.tab}&month=${location.month}`;
}

function BudgetPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const transactions = useTransactionStore((s) => s.transactions);
  const currency = useSettingsStore((s) => s.currency);
  const budgetStore = useBudgetStore();

  const routeTab: BudgetTab = searchParams.get('tab') === 'plan' ? 'plan' : 'track';
  const routeMonth = searchParams.get('month');
  const routeMonthValid = routeMonth !== null && parseBudgetMonth(routeMonth) !== null;
  const currentMonth = monthKey(startOfMonth(new Date()));
  const initialMonth = routeMonthValid && routeMonth ? routeMonth : currentMonth;
  const [tab, setTab] = useState<BudgetTab>(routeTab);
  const [selectedMonth, setSelectedMonth] = useState(initialMonth);
  const approvedRoute = useRef<string | null>(null);

  useEffect(() => {
    if (routeMonthValid) return;
    router.replace(budgetUrl({ tab: routeTab, month: currentMonth }), { scroll: false });
    if (routeMonth !== null) {
      toast.error('Invalid budget month in the link. Showing the current month.', { id: 'invalid-budget-month' });
    }
  }, [routeMonth, routeMonthValid, routeTab, currentMonth, router]);

  const period = budgetStore.getPeriod(selectedMonth);
  const { suggestion, suggestionIssue } = useMemo(
    () => {
      try {
        return { suggestion: suggestMonthlyBudget(selectedMonth, budgetStore.periods, transactions, currency) };
      } catch (error) {
        if (!(error instanceof BudgetHistoryError)) throw error;
        return { suggestion: null, suggestionIssue: error.message };
      }
    },
    [selectedMonth, budgetStore.periods, transactions, currency]
  );

  const tracking = useMemo(() => {
    if (tab !== 'track') return null;
    try {
      const { progress, history } = budgetStore.computeProgress(selectedMonth, transactions, currency);
      const current = history.excluded.filter(row => row.month === selectedMonth);
      const earlier = history.excluded.filter(row => row.month !== selectedMonth);
      return {
        progress, history,
        summary: computeSummaryTotals(progress, period?.income ?? null, currency),
        excluded: current.length > 0,
        notice: current.length
          ? `${history.totals.has(selectedMonth) ? 'Budget calculations include only activity' : 'No budget activity was'} billed in ${currency.code}. ${exclusionText(current)}`
          : '',
        trendNotice: history.trendIssue || (earlier.length
          ? `Earlier months in the trend include only ${currency.code} activity. ${exclusionText(earlier)}` : ''),
      };
    } catch (error) {
      if (error instanceof BudgetHistoryError || error instanceof BudgetAmountError) return error;
      throw error;
    }
  }, [tab, selectedMonth, transactions, currency, budgetStore, period]);

  const hasBudget = !!period;
  const hasAnyData = useMemo(() => hasBudget || transactions.some(t =>
    !Number.isNaN(t.date.getTime()) && monthKey(t.date) === selectedMonth),
  [hasBudget, transactions, selectedMonth]);

  const initialPlan = useMemo(() => findCarryForwardState({
    month: selectedMonth,
    periods: budgetStore.periods,
  }), [selectedMonth, budgetStore.periods]);
  const [editedPlan, setEditedPlan] = useState<typeof initialPlan | null>(null);
  // Only valid numbers enter the plan. Keep invalid edits across Plan/Track
  // switches and include them in the unsaved-change check.
  const [invalidText, setInvalidText] = useState<Record<string, string>>({});
  const [draftMonth, setDraftMonth] = useState(selectedMonth);
  if (draftMonth !== selectedMonth) {
    setDraftMonth(selectedMonth);
    setInvalidText({});
    setEditedPlan(null);
  }
  const plan = editedPlan ?? initialPlan;
  const { income: localIncome, allocations: localAllocations, hidden: localHidden } = plan;
  const hasInvalidText = Object.keys(invalidText).length > 0;
  const isDirty = hasInvalidText || isBudgetDirty(plan, initialPlan);
  const [pendingTransition, setPendingTransition] = useState<PendingTransition | null>(null);
  const currentUrl = budgetUrl({ tab, month: selectedMonth });
  const displayedLocation = `/budget${searchParams.size ? `?${searchParams}` : ''}`;

  useEffect(() => {
    if (routeMonth !== null && !routeMonthValid) return;
    const target = { tab: routeTab, month: initialMonth };
    const targetUrl = budgetUrl(target);
    const wasApproved = approvedRoute.current === targetUrl;
    approvedRoute.current = null;
    if (target.month !== selectedMonth && isDirty && !wasApproved) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- The browser moved while an unsaved plan remains open.
      setPendingTransition({ href: targetUrl, source: 'history' });
      return;
    }
    setPendingTransition(previous => previous?.source === 'history' ? null : previous);
    setTab(target.tab);
    setSelectedMonth(target.month);
  }, [routeTab, routeMonth, routeMonthValid, initialMonth, selectedMonth, isDirty]);

  useEffect(() => {
    if (!isDirty) return;

    const confirmPageExit = (event: Event) => {
      if (!(event instanceof CustomEvent) || typeof event.detail !== 'string') return;
      if (event.detail === '/budget') return;
      event.preventDefault();
      setPendingTransition({ href: event.detail, source: 'control' });
    };
    const handleHistory = (event: Event) => {
      if (!(event instanceof CustomEvent) || typeof event.detail !== 'string') return;
      if (window.location.pathname === '/budget') {
        if (event.detail === displayedLocation) {
          setPendingTransition(previous => previous?.source === 'history' ? null : previous);
        }
        return;
      }
      event.preventDefault();
      setPendingTransition({ href: event.detail, source: 'history' });
    };
    const confirmDocumentExit = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener(APP_NAVIGATION_REQUEST, confirmPageExit);
    window.addEventListener(APP_HISTORY_REQUEST, handleHistory);
    window.addEventListener('beforeunload', confirmDocumentExit);
    return () => {
      window.removeEventListener(APP_NAVIGATION_REQUEST, confirmPageExit);
      window.removeEventListener(APP_HISTORY_REQUEST, handleHistory);
      window.removeEventListener('beforeunload', confirmDocumentExit);
    };
  }, [isDirty, displayedLocation]);

  const requestTransition = useCallback((target: BudgetLocation) => {
    if (target.month === selectedMonth && target.tab === tab) return;
    const href = budgetUrl(target);
    if (target.month !== selectedMonth && isDirty) {
      setPendingTransition({ href, source: 'control' });
      return;
    }
    router.push(href, { scroll: false });
  }, [selectedMonth, tab, isDirty, router]);

  const handleMonthChange = useCallback((month: string) => {
    requestTransition({ tab, month });
  }, [tab, requestTransition]);

  const confirmDiscard = () => {
    if (!pendingTransition) return;
    const { href, source } = pendingTransition;
    setEditedPlan(null);
    setInvalidText({});
    setPendingTransition(null);
    approvedRoute.current = href;
    if (source === 'history') {
      router.replace(href, { scroll: false });
    } else {
      router.push(href, { scroll: false });
    }
  };

  const cancelDiscard = () => {
    if (pendingTransition?.source === 'history') {
      router.push(currentUrl, { scroll: false });
    }
    setPendingTransition(null);
  };

  const handleTabChange = useCallback((value: BudgetTab) => {
    requestTransition({ tab: value, month: selectedMonth });
  }, [selectedMonth, requestTransition]);

  const handleEditBudget = useCallback(() => {
    requestTransition({ tab: 'plan', month: selectedMonth });
  }, [selectedMonth, requestTransition]);

  const handleSave = useCallback(() => {
    if (hasInvalidText) return;
    const summary = computeAllocationSummary(localIncome, localAllocations, currency);
    const issue = wholeBudgetDraftIssue(localIncome, localAllocations, currency) ?? summary.validationIssue;
    if (localIncome <= 0 || issue || summary.isOverAllocated) {
      toast.error(issue ?? 'Set a positive budget and keep allocations within it.');
      return;
    }
    try {
      useBudgetStore.getState().savePlan(selectedMonth, {
        income: localIncome,
        allocations: Object.entries(localAllocations).map(([categoryId, amount]) => ({ categoryId, amount })),
        hiddenCategories: localHidden,
      });
    } catch {
      toast.error('Could not save this budget in browser storage. Your edits are still here. Check browser storage and try again.');
      return;
    }
    setEditedPlan(null);
    toast.success(`Budget for ${selectedMonth} saved`);
    handleTabChange('track');
  }, [selectedMonth, localIncome, localAllocations, localHidden, handleTabChange, currency, hasInvalidText]);

  const handleReset = () => {
    setEditedPlan(null);
    setInvalidText({});
  };

  const handleAutoFill = useCallback((history: AllocationHistory) => {
    if (hasInvalidText) return;
    let result;
    try {
      result = computeAutoFill({ history, localIncome, baseCurrency: currency });
    } catch (error) {
      if (!(error instanceof BudgetHistoryError) && !(error instanceof BudgetAmountError)) throw error;
      toast.error(error.message);
      return;
    }
    if (!result) return;
    setEditedPlan({ income: result.income, allocations: result.allocations, hidden: result.hidden });
  }, [hasInvalidText, localIncome, currency]);

  const handleApplyTemplate = useCallback((template: TemplateId, history: AllocationHistory) => {
    if (hasInvalidText) return;
    let result;
    try {
      result = computeTemplateAllocation({ history, template, localIncome, baseCurrency: currency });
    } catch (error) {
      if (!(error instanceof BudgetAmountError)) throw error;
      toast.error(error.message);
      return;
    }
    if (!result) return;
    if (result.historyIssue) toast.info(result.historyIssue);
    setEditedPlan({ income: result.income, allocations: result.allocations, hidden: result.hidden });
  }, [hasInvalidText, localIncome, currency]);

  const clearInvalid = (field: string) => {
    if (!(field in invalidText)) return;
    const next = { ...invalidText };
    delete next[field];
    setInvalidText(next);
  };

  const changeAmount = (field: string, amount: number | string) => {
    if (typeof amount === 'string') {
      setInvalidText({ ...invalidText, [field]: amount });
      return;
    }
    clearInvalid(field);
    setEditedPlan(field === 'total' ? { ...plan, income: amount }
      : { ...plan, allocations: { ...localAllocations, [field]: amount } });
  };

  const handleRemoveCategory = (categoryId: string) => {
    clearInvalid(categoryId);
    const allocations = { ...localAllocations };
    delete allocations[categoryId];
    const hidden = localHidden.includes(categoryId) ? localHidden : [...localHidden, categoryId];
    setEditedPlan({ ...plan, allocations, hidden });
  };

  const handleAddCategory = (categoryId: string) => {
    setEditedPlan({
      ...plan,
      allocations: { ...localAllocations, [categoryId]: localAllocations[categoryId] ?? 0 },
      hidden: localHidden.filter(id => id !== categoryId),
    });
  };

  // Derived: visible and hidden category lists
  const allCategoryIds = getBudgetableCategoryIds();
  const { visible: visibleCategoryIds, hidden: hiddenCategoryIds } = partitionCategories(allCategoryIds, localHidden, localAllocations);

  return (
    <div className="flex-1 overflow-y-auto">
      {/* Header */}
      <div className="border-b bg-card">
        <div className="px-6 py-4 flex items-center justify-between">
          <div>
            <h1 className="text-xl font-bold">Budget</h1>
            <p className="text-sm text-muted-foreground">Plan and track monthly spending and investments.</p>
          </div>
          <BudgetMonthPicker selectedMonth={selectedMonth} onMonthChange={handleMonthChange} />
        </div>
      </div>

      {/* Content */}
      <div className="p-6 space-y-4">
        {/* Tabs */}
        <div className="inline-flex gap-2 bg-card border border-border rounded-lg p-1">
          <button
            className={cn(
              'px-4 py-1.5 text-sm font-medium rounded-md transition-colors',
              tab === 'track'
                ? 'bg-background text-foreground'
                : 'text-muted-foreground hover:text-foreground/80'
            )}
            onClick={() => handleTabChange('track')}
          >
            Track
          </button>
          <button
            className={cn(
              'px-4 py-1.5 text-sm font-medium rounded-md transition-colors',
              tab === 'plan'
                ? 'bg-background text-foreground'
                : 'text-muted-foreground hover:text-foreground/80'
            )}
            onClick={() => handleTabChange('plan')}
          >
            Plan
          </button>
        </div>
        {tab === 'track' && !hasAnyData ? (
          <BudgetEmptyState
            selectedMonth={selectedMonth}
            onSetupBudget={handleEditBudget}
          />
        ) : tracking instanceof Error ? (
          <p role="alert">{tracking.message}</p>
        ) : tracking ? (
          <>
            <BudgetSummaryCards
              {...tracking.summary}
              selectedMonth={selectedMonth}
              excluded={tracking.excluded}
              currency={currency}
              hasBudget={hasBudget}
            />

            {tracking.notice && <p role="status" className="text-sm text-warning">* {tracking.notice}</p>}
            {!hasBudget && (
              <BudgetInfoBanner onSetBudget={handleEditBudget} />
            )}

            {hasBudget && (
              <BudgetHighlights progress={tracking.progress} currency={currency} />
            )}

            {tracking.trendNotice && <p className="text-sm text-muted-foreground">{tracking.trendNotice}</p>}
            <BudgetTable
              progress={tracking.progress}
              currency={currency}
              history={tracking.history}
              selectedMonth={selectedMonth}
              hasBudget={hasBudget}
              onEditBudget={handleEditBudget}
            />
          </>
        ) : (
          <BudgetPlanView
            month={selectedMonth}
            income={localIncome}
            allocations={localAllocations}
            visibleCategoryIds={visibleCategoryIds}
            hiddenCategoryIds={hiddenCategoryIds}
            currency={currency}
            transactions={transactions}
            isDirty={isDirty}
            invalidText={invalidText}
            suggestion={suggestion}
            suggestionIssue={suggestionIssue}
            onIncomeChange={income => changeAmount('total', income)}
            onAllocationChange={changeAmount}
            onRemoveCategory={handleRemoveCategory}
            onAddCategory={handleAddCategory}
            onAutoFill={handleAutoFill}
            onApplyTemplate={handleApplyTemplate}
            onReset={handleReset}
            onSave={handleSave}
          />
        )}
      </div>

      {/* Unsaved changes dialog */}
      <Dialog open={pendingTransition !== null} onOpenChange={open => { if (!open) cancelDiscard(); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Unsaved changes</DialogTitle>
            <DialogDescription>
              Discard your unsaved budget changes before leaving?
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={cancelDiscard}>Cancel</Button>
            <Button variant="destructive" onClick={confirmDiscard}>Discard</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default function BudgetPage() {
  return (
    <Suspense>
      <BudgetPageContent />
    </Suspense>
  );
}
