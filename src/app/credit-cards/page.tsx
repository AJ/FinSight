"use client";

import { useMemo, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { CreditCard, Upload, Info } from "lucide-react";
import { useCreditCardStore } from "@/lib/store/creditCardStore";
import { useTransactionStore } from "@/lib/store/transactionStore";
import { useUpload } from "@/components/layout/UploadContext";
import { SpendingPeriodControls, useSpendingPeriod } from '@/components/creditCard/SpendingPeriodControls';
import { CardSpendingBreakdown } from '@/components/creditCard/CardSpendingBreakdown';
import { CardFeesAndCharges } from '@/components/creditCard/CardFeesAndCharges';
import { InsightsPanel } from '@/components/insights/InsightsPanel';
import {
  TotalOutstandingWidget,
  DueDatesList,
  FinancialHealthScoreCard,
  // New components
  StatementHistoryCard,
  RepaymentPlanner,
  CashbackSummaryCard,
  RewardPointsCard,
  // Card display
  CreditCardsGrid,
  // Tabs
  SpendingTab,
} from "@/components/creditCard";

function StatementDetailsRequired({ feature }: { feature: string }) {
  return <p className="rounded-lg border border-border bg-card px-5 py-4 text-sm text-muted-foreground">
    Statement details are required to show {feature}.
  </p>;
}

export default function CreditCardsPage() {
  const { openUpload } = useUpload();
  const getAllUniqueCards = useCreditCardStore((state) => state.getAllUniqueCards);
  const statements = useCreditCardStore((state) => state.statements);
  const transactions = useTransactionStore((state) => state.transactions);
  const [activeTab, setActiveTab] = useState('cards');
  const spendingPeriod = useSpendingPeriod(transactions, statements);

  // Hydration-safe client gate without effect-driven setState.
  const isHydrated = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false
  );

  const uniqueCards = useMemo(() => statements.length ? getAllUniqueCards() : [], [getAllUniqueCards, statements]);
  const hasCardStatements = uniqueCards.length > 0;

  // Count CC transactions
  const ccTransactionCount = useMemo(() => {
    return transactions.filter((t) => t.sourceType === "credit_card").length;
  }, [transactions]);
  // Presence uses all saved rows, not just the selected spending period.
  const hasCardData = hasCardStatements || ccTransactionCount > 0;

  // Wait for hydration to prevent SSR mismatch
  if (!isHydrated) {
    return (
      <div className="flex-1 overflow-y-auto">
        <div className="border-b border-border bg-card">
          <div className="px-6 py-4">
            <h1 className="text-xl font-bold text-foreground flex items-center gap-2">
              <CreditCard className="w-5 h-5" />
              Credit Cards
            </h1>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto">
      {/* Page Header */}
      <div className="border-b border-border bg-card">
        <div className="px-6 py-4">
          <h1 className="text-xl font-bold text-foreground flex items-center gap-2">
            <CreditCard className="w-5 h-5" />
            Credit Cards
          </h1>
          <p className="text-sm text-muted-foreground">
            {hasCardStatements ? (
              <>
                {uniqueCards.length} card{uniqueCards.length > 1 ? "s" : ""} tracked •{" "}
                {ccTransactionCount} transactions
              </>
            ) : ccTransactionCount > 0 ? (
              `${ccTransactionCount} imported card transaction${ccTransactionCount === 1 ? '' : 's'}`
            ) : (
              "Upload a credit card statement to get started"
            )}
          </p>
        </div>
      </div>

      {/* Main Content */}
      <div className="p-6">
        {!hasCardData ? (
          /* Empty State */
          <div className="flex flex-col items-center justify-center py-16 text-center">
            <CreditCard className="w-16 h-16 text-muted-foreground mb-4" />
            <h2 className="text-xl font-semibold mb-2">No Credit Card Data</h2>
            <p className="text-muted-foreground mb-6 max-w-md">
              Upload a credit card statement (PDF) to see your utilization,
              payment due dates, and spending analytics.
            </p>
            <Button onClick={openUpload}>
              <Upload className="w-4 h-4 mr-2" />
              Upload Statement
            </Button>
          </div>
        ) : (
          <>
            {/* KPI Row - 3 compact cards */}
            {hasCardStatements ? <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
              <TotalOutstandingWidget />
              <DueDatesList compact />
              <FinancialHealthScoreCard compact />
            </div> : <section aria-label="Missing statement details" className="mb-6 flex flex-wrap items-center justify-between gap-4 rounded-lg border border-border bg-card px-4 py-3">
              <div className="flex min-w-0 items-start gap-3">
                <Info className="mt-1 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <div>
                  <p className="text-sm font-medium">Transactions are available. Statement details are not.</p>
                  <p className="text-sm text-muted-foreground">Balances, credit limits and due dates cannot be established from these transactions alone.</p>
                </div>
              </div>
              <Button type="button" variant="outline" className="min-h-11 shrink-0" onClick={openUpload}>Import statement</Button>
            </section>}

            {/* Tabbed Content */}
            <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-6 min-w-0">
              <TabsList className="h-auto group-data-[orientation=horizontal]/tabs:h-auto w-full flex-wrap justify-start lg:w-auto">
                <TabsTrigger value="cards">Cards</TabsTrigger>
                <TabsTrigger value="spending">Spending</TabsTrigger>
                <TabsTrigger value="insights">AI Insights</TabsTrigger>
                <TabsTrigger value="strategy">Repayment Strategy</TabsTrigger>
                <TabsTrigger value="rewards">Rewards</TabsTrigger>
                <TabsTrigger value="statements">Statements &amp; Charges</TabsTrigger>
              </TabsList>

              {(activeTab === 'spending' || activeTab === 'cards' || activeTab === 'statements') && <SpendingPeriodControls period={spendingPeriod} cardCharges={activeTab === 'statements'} />}

              <TabsContent value="cards">
                <div className={hasCardStatements ? 'grid grid-cols-1 items-start gap-6 lg:grid-cols-2' : 'mx-auto w-full max-w-3xl'}>
                  {hasCardStatements && <Card role="region" aria-labelledby="your-cards-heading" className="min-w-0 lg:h-[26rem]">
                    <CardHeader className="shrink-0 pb-2">
                      <CardTitle><h2 id="your-cards-heading" className="text-sm">Your Cards</h2></CardTitle>
                    </CardHeader>
                    <CardContent role="region" aria-label="Your cards list" tabIndex={0}
                      className="mx-4 min-h-0 px-2 pb-1 lg:flex-1 lg:overflow-y-auto [scrollbar-gutter:stable] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                      <CreditCardsGrid />
                    </CardContent>
                  </Card>}
                  <CardSpendingBreakdown transactions={spendingPeriod.transactions}
                    activityTransactions={spendingPeriod.activityTransactions}
                    period={spendingPeriod.comparison?.currentPeriod ?? null} periodLabel={spendingPeriod.periodLabel} />
                </div>
              </TabsContent>

              <TabsContent value="spending" className="space-y-6">
                <SpendingTab transactions={spendingPeriod.transactions} comparison={spendingPeriod.comparison} months={Number(spendingPeriod.periodMonths)} />
              </TabsContent>

              <TabsContent value="insights" className="space-y-6">
                <InsightsPanel scope="credit_card" endingMonth={spendingPeriod.endingMonth}
                  months={Number(spendingPeriod.periodMonths)}
                  renderPeriodControls={(action, status) => <SpendingPeriodControls period={spendingPeriod} action={action} status={status} />} />
              </TabsContent>

              <TabsContent value="strategy" className="space-y-6">
                {hasCardStatements ? <RepaymentPlanner /> : <StatementDetailsRequired feature="repayment planning" />}
              </TabsContent>

              <TabsContent value="statements" className="space-y-6">
                {hasCardStatements ? <StatementHistoryCard /> : <StatementDetailsRequired feature="statement history" />}
                <CardFeesAndCharges transactions={transactions} statements={statements}
                  period={spendingPeriod.comparison?.currentPeriod ?? null} periodLabel={spendingPeriod.periodLabel} />
              </TabsContent>

              <TabsContent value="rewards" className="space-y-6">
                {hasCardStatements ? <>
                  <CashbackSummaryCard />
                  <RewardPointsCard />
                </> : <StatementDetailsRequired feature="statement-reported rewards" />}
              </TabsContent>
            </Tabs>
          </>
        )}
      </div>
    </div>
  );
}

