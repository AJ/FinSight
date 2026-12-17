'use client';

import { useMemo, useEffect, useState } from 'react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { needsSavedClassification } from '@/lib/review/savedClassification';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useBudgetStore } from '@/lib/store/budgetStore';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { Card, CardContent } from '@/components/ui/card';
import { CategoryPieChart } from '@/components/dashboard/CategoryPieChart';
import { TrendLineChart } from '@/components/dashboard/TrendLineChart';
import { FinancialHealthCard } from '@/components/dashboard/FinancialHealthCard';
import { AnomalySummaryCard } from '@/components/dashboard/AnomalySummaryCard';
import { InsightsPanel } from '@/components/insights/InsightsPanel';
import { RecurringPaymentsSummary } from '@/components/recurring/RecurringPaymentsSummary';
import { NetPositionWidget, CreditUtilizationCard, DueDatesList } from '@/components/creditCard';
import {
  CreditCard as CreditCardIcon,
  AlertTriangle,
  ArrowRight,
  Wallet,
  Upload,
  BarChart3,
  Sparkles,
  PiggyBank,
  TrendingUp,
  Info,
} from 'lucide-react';
import { format } from 'date-fns';
import { useUpload } from '@/components/layout/UploadContext';
import { computeFlowMetrics, type FlowMetrics, type MetricRole } from '@/lib/analytics';
import { SourceType } from '@/models/SourceType';
import { monetaryRows, transactionMoney, formatCheckedMoney, BANK_FLOW_ROLES } from '@/lib/analytics/monetaryPresentation';
import { MonetaryNotice } from '@/components/shared/MonetaryNotice';
import { toast } from 'sonner';
import { checkLLMConnection } from '@/lib/store/llmConnectionStore';
import { useOnboardingStore } from '@/lib/store/onboardingStore';
import { BudgetNotificationBanner } from '@/components/budget/BudgetNotificationBanner';
import { usePersistHydrated } from '@/lib/store/usePersistHydrated';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';

function MetricInfo({ label, explanation }: { label: string; explanation: string }) {
  const [open, setOpen] = useState(false);
  return <TooltipProvider><Tooltip open={open} onOpenChange={setOpen}>
    <TooltipTrigger asChild><button type="button" aria-label={`About ${label}`} onClick={() => setOpen(value => !value)}
      className="inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <Info className="size-4" aria-hidden="true" />
    </button></TooltipTrigger>
    <TooltipContent className="whitespace-pre-line">{explanation}</TooltipContent>
  </Tooltip></TooltipProvider>;
}

export default function DashboardPage() {
  const isTransactionStoreHydrated = usePersistHydrated(useTransactionStore);
  const isBudgetStoreHydrated = usePersistHydrated(useBudgetStore);
  const isSettingsStoreHydrated = usePersistHydrated(useSettingsStore);
  const isCreditCardStoreHydrated = usePersistHydrated(useCreditCardStore);
  const isOnboardingStoreHydrated = usePersistHydrated(useOnboardingStore);

  const transactions = useTransactionStore((state) => state.transactions);
  const classificationCount = useMemo(() => transactions.filter(needsSavedClassification).length, [transactions]);
  const bankSummaries = useTransactionStore((state) => state.bankSummaries);
  // Presence is independent of accounting contributions: transfers can legitimately yield zero.
  const hasBankTransactions = transactions.some(transaction => transaction.sourceType === SourceType.Bank);
  const currency = useSettingsStore((state) => state.currency);
  const bankMoney = useMemo(() => {
    const measure = (roles: readonly MetricRole[], field: keyof FlowMetrics) => {
      const rows = monetaryRows(transactions, roles, SourceType.Bank);
      const readiness = transactionMoney(rows, currency);
      const times = rows.map(row => row.date.getTime());
      const value = readiness.status === 'blocked' ? null : !rows.length ? 0
        : computeFlowMetrics(rows, { start: new Date(times.reduce((a, b) => Math.min(a, b))), end: new Date(times.reduce((a, b) => Math.max(a, b))) }, 'bank')[field];
      return { readiness, value, text: value === null ? 'Not available' : formatCheckedMoney(value, readiness, currency) };
    };
    return { ncf: measure(BANK_FLOW_ROLES, 'ncf'), inflow: measure(['inflow'], 'inflow'),
      outflow: measure(['outflow'], 'outflow'), investment: measure(['investment'], 'investment'),
      debt: measure(['debtPayment'], 'debtPayments') };
  }, [transactions, currency]);

  // Credit card store
  const hasCCData = useCreditCardStore((state) => state.getAllUniqueCards().length > 0);
  const hasBalanceData = bankSummaries.length > 0 || hasCCData;

  // Upload context
  const { openUpload } = useUpload();

  // Check LLM connection and show toast if offline (only once)
  const [hasCheckedLLM, setHasCheckedLLM] = useState(false);
  const hasCompletedOnboarding = useOnboardingStore((state) => state.hasCompletedOnboarding);

  useEffect(() => {
    if (hasCheckedLLM || !hasCompletedOnboarding) return;

    const checkConnection = async () => {
      try {
        const status = await checkLLMConnection();
        if (!status.connected) {
          toast.error('AI is offline', {
            description: 'Connect Ollama or LM Studio to parse statements. Go to Settings to configure.',
            action: {
              label: 'Settings',
              onClick: () => window.location.href = '/settings',
            },
          });
        }
      } catch {
        toast.error('AI is offline', {
          description: 'Connect Ollama or LM Studio to parse statements. Go to Settings to configure.',
          action: {
            label: 'Settings',
            onClick: () => window.location.href = '/settings',
          },
        });
      }
      setHasCheckedLLM(true);
    };

    // Delay check slightly to avoid race conditions
    const timer = setTimeout(checkConnection, 500);
    return () => clearTimeout(timer);
  }, [hasCheckedLLM, hasCompletedOnboarding]);

  // Calculate stats
  const stats = useMemo(() => {
    // Match the central dated-calculation boundary without manufacturing dates for bad rows.
    const validTransactions = transactions.filter((t) => {
      const d = t.date instanceof Date ? t.date : new Date(t.date);
      return !isNaN(d.getTime());
    });
    if (validTransactions.length === 0) {
      return { inflow: 0, outflow: 0, investments: 0, debtPayments: 0, netCashFlow: 0, netCashRate: null, period: 'No dated data' };
    }

    const dates = validTransactions
      .map(t => (t.date instanceof Date ? t.date : new Date(t.date)))
      .sort((a, b) => a.getTime() - b.getTime());
    const firstDate = dates[0];
    const lastDate = dates[dates.length - 1];

    // Investments and debt payments are included components of full bank outflow, not extra deductions.
    const usable = monetaryRows(validTransactions, BANK_FLOW_ROLES, SourceType.Bank);
    const readiness = transactionMoney(usable, currency);
    const metrics = readiness.status === 'blocked' ? null : computeFlowMetrics(validTransactions, { start: firstDate, end: lastDate }, 'bank');
    if (!metrics) return { inflow: 0, outflow: 0, investments: 0, debtPayments: 0, netCashFlow: 0,
      netCashRate: null, period: `${format(firstDate, 'MMM yyyy')} - ${format(lastDate, 'MMM yyyy')}` };
    const inflow = metrics.inflow;
    const outflow = metrics.outflow;
    const investments = metrics.investment;
    const debtPayments = metrics.debtPayments;
    const netCashFlow = metrics.ncf;
    const netCashRate = metrics.inflow > 0 ? (metrics.ncf / metrics.inflow) * 100 : null;

    const period = firstDate && lastDate
      ? `${format(firstDate, 'MMM yyyy')} - ${format(lastDate, 'MMM yyyy')}`
      : 'All time';

    return { inflow, outflow, investments, debtPayments, netCashFlow, netCashRate, period };
  }, [transactions, currency]);

  const isReady =
    isTransactionStoreHydrated &&
    isBudgetStoreHydrated &&
    isSettingsStoreHydrated &&
    isCreditCardStoreHydrated &&
    isOnboardingStoreHydrated;

  if (!isReady) {
    return <div className="flex-1 bg-background" aria-hidden="true" />;
  }

  // Empty state
  if (transactions.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center p-8">
        <div className="text-center max-w-md">
          {/* Icon */}
          <div className="w-20 h-20 mx-auto mb-6 rounded-xl bg-primary flex items-center justify-center">
            <BarChart3 className="w-10 h-10 text-white" />
          </div>

          {/* Title */}
          <h2 className="text-2xl font-bold text-foreground mb-3">
            Welcome to FinSight
          </h2>
          <p className="text-muted-foreground mb-8">
            Upload a bank statement to discover spending patterns, track subscriptions,
            and get personalized insights about your finances.
          </p>

          {/* CTA */}
          <button
            onClick={openUpload}
            className="inline-flex items-center gap-2 px-6 py-3 bg-primary text-primary-foreground rounded-lg font-medium hover:bg-primary/90 transition-colors"
          >
            <Upload className="w-4 h-4" />
            Upload Statement
          </button>

          {/* Features */}
          <div className="grid grid-cols-3 gap-4 mt-10">
            <div className="text-center">
              <div className="w-10 h-10 mx-auto mb-2 rounded-lg bg-primary/15 flex items-center justify-center">
                <TrendingUp className="w-5 h-5 text-primary" />
              </div>
              <p className="text-xs text-muted-foreground">Spending Trends</p>
            </div>
            <div className="text-center">
              <div className="w-10 h-10 mx-auto mb-2 rounded-lg bg-primary/15 flex items-center justify-center">
                <Sparkles className="w-5 h-5 text-primary" />
              </div>
              <p className="text-xs text-muted-foreground">Smart Detection</p>
            </div>
            <div className="text-center">
              <div className="w-10 h-10 mx-auto mb-2 rounded-lg bg-primary/15 flex items-center justify-center">
                <PiggyBank className="w-5 h-5 text-primary" />
              </div>
              <p className="text-xs text-muted-foreground">AI Insights</p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Dashboard with data
  return (
    <div className="min-w-0 flex-1 overflow-y-auto">
      {/* Page Header */}
      <div className="border-b border-border bg-card">
        <div className="px-6 py-4">
          <h1 className="text-xl font-bold text-foreground">Dashboard</h1>
          <p className="text-sm text-muted-foreground">
            {transactions.length} transactions • {stats.period}
          </p>
        </div>
      </div>

      {/* Main Content */}
      <div className="@container space-y-6 p-6">
        {classificationCount > 0 && (
          <section aria-labelledby="classification-heading"
            className="grid grid-cols-[auto_1fr] items-start gap-3 rounded-lg border border-amber-500/35 bg-amber-500/10 p-4 @min-[44rem]:grid-cols-[auto_1fr_auto]">
            <AlertTriangle className="mt-0.5 size-5 text-amber-400" aria-hidden="true" />
            <div>
              <h2 id="classification-heading" className="font-semibold text-amber-400">
                {classificationCount === 1 ? '1 saved transaction needs classification' : `${classificationCount} saved transactions need classification`}
              </h2>
              <p className="mt-1 text-sm">
                {classificationCount === 1 ? 'This transaction is' : 'These transactions are'} excluded from spending and income totals. Bank deposits and payments still count toward cash flow.
              </p>
            </div>
            <Button asChild className="col-start-2 justify-self-start self-center @min-[44rem]:col-start-3">
              <Link href="/transactions?classification=needed">View transactions <ArrowRight aria-hidden="true" /></Link>
            </Button>
          </section>
        )}
        {/* Budget Notification Banner */}
        <BudgetNotificationBanner />

        {/* Keep the health and cash-flow cards readable beside narrow navigation. */}
        {hasBankTransactions ? (
        <div className="grid min-w-0 grid-cols-1 gap-4 @min-[48rem]:grid-cols-[30%_1fr]">
          {/* Health Score — left column, ~30% */}
          <FinancialHealthCard />

          {/* Hero cards — right column, ~70% */}
          <div className="@container flex min-w-0 flex-col gap-2.5 h-full">
            {/* Net Cash Flow — full width of right column */}
            <div className="bg-card rounded-lg border border-border p-5">
              <div className="flex items-center gap-2 mb-1">
                <span className="text-xs text-muted-foreground uppercase tracking-wider">Net Cash Flow</span>
                <MetricInfo label="Net Cash Flow" explanation="Bank net cash flow = Inflow − Outflow. Investments and debt payments are already included in Outflow; they are not subtracted again. Own-account transfers are excluded." />
              </div>
              <div className="flex min-w-0 flex-wrap items-baseline gap-4">
                <span className="max-w-full break-all text-3xl font-bold text-foreground">{bankMoney.ncf.text}</span>
                <span className="text-sm font-semibold text-primary">{stats.netCashRate === null ? 'Net cash rate unavailable' : `${stats.netCashRate.toFixed(1)}% net cash rate`}</span>
                {stats.netCashRate === null && <MetricInfo label="Net cash rate" explanation="Net cash rate is bank net cash flow divided by bank inflow. It requires positive bank inflow and compatible, valid billed amounts." />}
              </div>
              <MonetaryNotice readiness={bankMoney.ncf.readiness} />
            </div>
            {/* Inflow | Outflow */}
            <div className="grid grid-cols-1 gap-2.5 @min-[28rem]:grid-cols-2">
              <div className="bg-card rounded-lg border border-border p-4">
                <div className="flex items-center gap-2 mb-1.5">
                  <span className="text-xs text-muted-foreground uppercase tracking-wider">Inflow</span>
                  <MetricInfo label="Inflow" explanation={'Bank receipts include earnings, borrowing, refunds, cashback and investment proceeds. Own-account transfers and card credits are excluded.\n\nIncome includes bank transactions classified as earnings, interest received or dividends. Borrowing, refunds, cashback and whole investment or lending repayments are not income. Gains or interest bundled into those repayments are not calculated separately.'} />
                </div>
                <span className="text-2xl font-bold text-emerald-500">{bankMoney.inflow.text}</span>
                <MonetaryNotice readiness={bankMoney.inflow.readiness} />
              </div>
              <div className="bg-card rounded-lg border border-border p-4">
                <div className="flex items-center gap-2 mb-1.5">
                  <span className="text-xs text-muted-foreground uppercase tracking-wider">Outflow</span>
                  <MetricInfo label="Outflow" explanation="All included bank payments, including purchases, charges, ATM withdrawals, investments and debt payments. Refunds and bank cashback are receipts, not deductions from Outflow. Own-account transfers and card activity are excluded." />
                </div>
                <span className="text-2xl font-bold text-red-500">{bankMoney.outflow.text}</span>
                <MonetaryNotice readiness={bankMoney.outflow.readiness} />
              </div>
            </div>
            {/* Investments | Debt Payments — flex-1 to fill remaining height */}
            <div className="grid flex-1 grid-cols-1 gap-2.5 @min-[28rem]:grid-cols-2">
              <div className="bg-card rounded-lg border border-border p-4">
                <div className="flex items-center gap-2 mb-1.5">
                  <span className="text-xs text-muted-foreground uppercase tracking-wider">Investments</span>
                  <MetricInfo label="Investments" explanation="Bank payments classified as investments. Included in Outflow, not an additional deduction from net cash flow. Returned investment capital is a bank receipt." />
                </div>
                <span className="text-2xl font-bold text-blue-500">{bankMoney.investment.text}</span>
                <MonetaryNotice readiness={bankMoney.investment.readiness} />
                <p className="text-sm text-muted-foreground">Included in Outflow</p>
              </div>
              <div className="bg-card rounded-lg border border-border p-4">
                <div className="flex items-center gap-2 mb-1.5">
                  <span className="text-xs text-muted-foreground uppercase tracking-wider">Debt Payments</span>
                  <MetricInfo label="Debt Payments" explanation="Bank repayments of borrowing and credit-card bills. Included in Outflow, not an additional deduction from net cash flow or new card spending." />
                </div>
                <span className="text-2xl font-bold text-amber-500">{bankMoney.debt.text}</span>
                <MonetaryNotice readiness={bankMoney.debt.readiness} />
                <p className="text-sm text-muted-foreground">Included in Outflow</p>
              </div>
            </div>
          </div>
        </div>
        ) : (
          <section aria-label="Bank cash flow" className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-border bg-card px-5 py-4">
            <div>
              <h2 className="text-base font-semibold">Bank cash flow</h2>
              <p className="text-sm text-muted-foreground">Import a bank statement to see bank cash flow.</p>
            </div>
            <button type="button" onClick={openUpload}
              className="inline-flex min-h-11 items-center gap-2 rounded-md border border-border px-4 py-2 text-sm font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <Upload className="size-4" aria-hidden="true" />Import bank statement
            </button>
          </section>
        )}

        {/* Charts */}
        <div className={hasBankTransactions ? 'grid lg:grid-cols-2 gap-6' : 'grid gap-6'}>
          <CategoryPieChart
            transactions={transactions}
          />
          {hasBankTransactions && <TrendLineChart transactions={transactions} />}
        </div>

        {/* Recorded balances and credit widgets */}
        <section aria-labelledby="balances-and-credit-heading" className="@container">
          <h2 id="balances-and-credit-heading" className="text-lg font-semibold flex items-center gap-2 mb-4">
            <Wallet className="w-5 h-5" aria-hidden="true" />
            Balances &amp; Credit
          </h2>

          {/* Reserve 20rem per widget plus the gaps using the width beside the sidebar. */}
          <div className={hasBalanceData ? 'grid grid-cols-1 gap-4 @min-[41rem]:grid-cols-2 @min-[62rem]:grid-cols-3' : 'grid grid-cols-1 gap-4'}>
            {/* The widget handles missing/unknown bank balances; card data is not its prerequisite. */}
            {hasBalanceData && <NetPositionWidget />}
            {hasCCData ? (
              <>
                <CreditUtilizationCard />
                <DueDatesList />
              </>
            ) : (
            <Card className={`border-dashed border-border${hasBalanceData ? ' @min-[62rem]:col-span-2' : ''}`}>
              <CardContent className="py-8 text-center">
                <CreditCardIcon className="w-10 h-10 mx-auto mb-3 text-muted-foreground" />
                <p className="text-muted-foreground mb-4">
                  Upload a credit card statement to see utilization and due dates.
                </p>
                <button
                  onClick={openUpload}
                  className="inline-flex items-center gap-2 text-primary hover:underline"
                >
                  <Upload className="w-4 h-4" />
                  Upload Statement
                </button>
              </CardContent>
            </Card>
            )}
          </div>
        </section>

        {/* Recurring Payments Summary */}
        <RecurringPaymentsSummary />

        {/* Anomaly Summary */}
        <AnomalySummaryCard />

        {/* AI Insights */}
        <InsightsPanel />
      </div>
    </div>
  );
}
