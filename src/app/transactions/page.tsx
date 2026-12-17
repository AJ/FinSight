"use client";
import { identityText } from '@/lib/statements/identity';

export const dynamic = "force-dynamic";

import { useState, useMemo, useCallback, useEffect, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { needsSavedClassification } from "@/lib/review/savedClassification";
import { usePersistHydrated } from "@/lib/store/usePersistHydrated";
import { useTransactionStore } from "@/lib/store/transactionStore";
import { useSettingsStore } from "@/lib/store/settingsStore";
import { debugError } from '@/lib/utils/debug';
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { InternationalTransactionIndicator } from "@/components/transactions/InternationalTransactionIndicator";
import {
  Search,
  RefreshCw,
  AlertCircle,
  AlertTriangle,
  Loader2,
  CreditCard,
  Landmark,
  SlidersHorizontal,
  X,
  Pencil,
} from "lucide-react";
import { format } from "date-fns";
import { formatBilledAmount } from "@/lib/currencyFormatter";
import { CategoryBadge, getCategoryDisplay } from "@/components/transactions/CategoryBadge";
import { TransactionEditDialog } from '@/components/transactions/TransactionEditDialog';
import { TransactionFlags } from '@/components/transactions/TransactionFlags';
import { hasActiveAnomaly, needsAttention } from "@/lib/review/reviewReasons";
import { DEFAULT_CATEGORIES } from "@/lib/categorization/categories";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { hasRole, isExcludedRole } from "@/lib/analytics";
import type { Transaction } from "@/types";
import {
  applyFilters,
  activeAnomalyCount as countActiveAnomalies,
  hasFilters as hasActiveFilters,
  isAllSelected as computeIsAllSelected,
  type FilterState,
} from "./pageFilters";

// Category filter lists alphabetically (registration order is irrelevant to the
// UI — it only matters for the LLM prompt). "other" is pinned last to match the
// shared transaction edit dialog convention.
const SORTED_CATEGORY_FILTERS = (() => {
  const regular = DEFAULT_CATEGORIES.filter((c) => c.id !== "other").sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const other = DEFAULT_CATEGORIES.find((c) => c.id === "other");
  return other ? [...regular, other] : regular;
})();

function TransactionsPageContent() {
  const searchParams = useSearchParams();
  const hydrated = usePersistHydrated(useTransactionStore);
  const transactions = useTransactionStore((state) => state.transactions);
  const classificationCount = useMemo(() => transactions.filter(needsSavedClassification).length, [transactions]);
  const classificationRequested = searchParams.get('classification') === 'needed';
  const classificationOnly = classificationRequested && classificationCount > 0;
  // Keep the Dashboard link reloadable, but never restore a cleared filter.
  const clearClassification = useCallback(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get('classification') !== 'needed') return;
    url.searchParams.delete('classification');
    window.history.replaceState(null, '', url);
  }, []);
  useEffect(() => {
    if (hydrated && classificationRequested && !classificationCount) clearClassification();
  }, [hydrated, classificationRequested, classificationCount, clearClassification]);
  const selectedIds = useTransactionStore((state) => state.selectedIds);
  const toggleSelection = useTransactionStore((state) => state.toggleSelection);
  const clearSelection = useTransactionStore((state) => state.clearSelection);
  const editTransaction = useTransactionStore((state) => state.editTransaction);
  const getTransactionsNeedingReview = useTransactionStore((state) => state.getTransactionsNeedingReview);

  const currency = useSettingsStore((state) => state.currency);
  const llmProvider = useSettingsStore((state) => state.llmProvider);
  const llmServerUrl = useSettingsStore((state) => state.llmServerUrl);
  const llmModel = useSettingsStore((state) => state.llmModel);

  const [searchTerm, setSearchTerm] = useState("");
  const [filterCategory, setFilterCategory] = useState<string>("all");
  const [filterType, setFilterType] = useState<string>("all");
  const [filterSource, setFilterSource] = useState<string>("all");
  const [filterAnomaly, setFilterAnomaly] = useState<boolean>(
    searchParams.get("anomaly") === "true"
  );
  const [filterNeedsReview, setFilterNeedsReview] = useState<boolean>(false);
  const [isCategorizing, setIsCategorizing] = useState(false);
  const [editingTransaction, setEditingTransaction] = useState<Transaction | null>(null);
  // Each click requests one jump, even if the same match is already highlighted.
  const [matchRequest, setMatchRequest] = useState<{ id: string } | null>(null);

  // Count active anomalies
  const activeAnomalyCount = useMemo(
    () => countActiveAnomalies(transactions),
    [transactions],
  );

  const filterState = useMemo<FilterState>(
    () => ({
      search: searchTerm,
      category: filterCategory,
      type: filterType as FilterState["type"],
      source: filterSource as FilterState["source"],
      anomalyOnly: filterAnomaly,
      needsReviewOnly: filterNeedsReview,
      classificationOnly,
    }),
    [searchTerm, filterCategory, filterType, filterSource, filterAnomaly, filterNeedsReview, classificationOnly],
  );

  const filteredTransactions = useMemo(
    () => applyFilters(transactions, filterState),
    [transactions, filterState],
  );

  const showMatchingTransaction = useCallback((id: string) => {
    if (!transactions.some(transaction => transaction.id === id)) {
      toast.error('The matching transaction is no longer available.');
      return;
    }
    if (!filteredTransactions.some(transaction => transaction.id === id)) {
      setSearchTerm('');
      setFilterCategory('all');
      setFilterType('all');
      setFilterSource('all');
      setFilterAnomaly(false);
      setFilterNeedsReview(false);
      clearClassification();
      toast.info('Filters cleared to show the matching transaction.');
    }
    setMatchRequest({ id });
  }, [transactions, filteredTransactions, clearClassification]);

  useEffect(() => {
    if (!matchRequest) return;
    const match = Array.from(document.querySelectorAll<HTMLTableRowElement>('tr[data-transaction-id]'))
      .find(row => row.dataset.transactionId === matchRequest.id);
    if (!match) return;
    match.scrollIntoView({ block: 'center', behavior: 'smooth' });
    match.focus({ preventScroll: true });
  }, [matchRequest]);

  // Auto-clear anomaly filter when no anomalies remain
  useEffect(() => {
    if (filterAnomaly && activeAnomalyCount === 0) {
      setFilterAnomaly(false);
    }
  }, [filterAnomaly, activeAnomalyCount]);

  const needsReviewCount = getTransactionsNeedingReview().length;
  useEffect(() => {
    if (filterNeedsReview && needsReviewCount === 0) setFilterNeedsReview(false);
  }, [filterNeedsReview, needsReviewCount]);
  const selectedCount = selectedIds.length;
  const isAllSelected = computeIsAllSelected(filteredTransactions, selectedIds);

  const handleSelectAll = useCallback(() => {
    if (isAllSelected) {
      clearSelection();
    } else {
      const filteredIds = filteredTransactions.map((t) => t.id);
      useTransactionStore.getState().setSelectedIds(filteredIds);
    }
  }, [isAllSelected, clearSelection, filteredTransactions]);

  const runCategorization = async (txns: typeof transactions) => {
    if (txns.length === 0) return;

    const requestedTransactions = txns.map(transaction => transaction.cloneWith({}));
    setIsCategorizing(true);
    const toastId = toast.loading(`Categorizing ${txns.length} transactions...`);

    try {
      const { recategorizeStoredTransactions, mergeRecategorizedTransactions } = await import("@/lib/services/transactionEnrichmentService");
      const recategorizedTransactions = await recategorizeStoredTransactions(requestedTransactions, {
        provider: llmProvider,
        baseUrl: llmServerUrl,
        model: llmModel || undefined,
      });

      const currentTransactions = useTransactionStore.getState().transactions;
      const mergedTransactions = mergeRecategorizedTransactions(
        currentTransactions, recategorizedTransactions, requestedTransactions,
      );
      const appliedTransactions = mergedTransactions.filter((transaction, index) => transaction !== currentTransactions[index]);
      const reviewCount = appliedTransactions.filter(transaction => needsAttention(transaction.reviewReasons)).length;
      const skippedCount = recategorizedTransactions.length - appliedTransactions.length;
      useTransactionStore.getState().replaceTransactions(mergedTransactions);

      toast.success("Categorization complete", {
        id: toastId,
        description: `${appliedTransactions.length} categorized. ${reviewCount} need review.${skippedCount ? ` ${skippedCount} skipped because it was manual, unresolved or changed.` : ''}`
      });
    } catch (error) {
      debugError({ file: 'app/transactions/page.tsx', method: 'runCategorization', sensitive: true }, 'Categorize', error);
      toast.error("Categorization failed", {
        id: toastId,
        description: error instanceof Error ? error.message : "Please try again"
      });
    } finally {
      setIsCategorizing(false);
      clearSelection();
    }
  };

  const handleCategorizeAll = () => runCategorization(transactions);
  const handleCategorizeSelected = () => {
    const selected = transactions.filter((t) => selectedIds.includes(t.id));
    runCategorization(selected);
  };
  const hasFilters = hasActiveFilters(filterState);

  const clearFilters = () => {
    setSearchTerm("");
    setFilterCategory("all");
    setFilterType("all");
    setFilterSource("all");
    setFilterAnomaly(false);
    setFilterNeedsReview(false);
    clearClassification();
  };

  return (
    <div className="flex-1 overflow-y-auto flex flex-col">
      {/* Page Header */}
      <div className="border-b border-border bg-card shrink-0">
        <div className="px-6 py-4 flex items-center justify-between">
          <div>
            <h1 className="text-xl font-bold text-foreground">Transactions</h1>
            <p className="text-sm text-muted-foreground">
              {transactions.length} transactions
              {needsReviewCount > 0 && (
                <span className="text-amber-500 ml-2">
                  {needsReviewCount} need review
                </span>
              )}
            </p>
          </div>

          {/* Primary Actions */}
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={handleCategorizeAll}
              disabled={isCategorizing || transactions.length === 0}
            >
              {isCategorizing ? (
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
              ) : (
                <RefreshCw className="w-4 h-4 mr-2" />
              )}
              Reprocess All
            </Button>
          </div>
        </div>
      </div>

      {/* Filters Bar */}
      <div className="border-b border-border bg-muted/30 shrink-0">
        <div className="px-6 py-3 flex flex-wrap items-center gap-3">
          {/* Search */}
          <div className="relative flex-1 min-w-[200px] max-w-md">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
            <Input
              placeholder="Search descriptions..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="pl-9 h-9 bg-background"
            />
          </div>

          <div className="flex items-center gap-2">
            <SlidersHorizontal className="w-4 h-4 text-muted-foreground" />
          </div>

          {/* Category filter */}
          <Select value={filterCategory} onValueChange={setFilterCategory}>
            <SelectTrigger className="w-[160px] h-9 bg-background">
              <SelectValue placeholder="Category" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Categories</SelectItem>
              {SORTED_CATEGORY_FILTERS.map((cat) => {
                const display = getCategoryDisplay(cat.id);
                const IconComponent = display.icon;
                return (
                  <SelectItem key={cat.id} value={cat.id}>
                    <span className="flex items-center gap-2">
                      <IconComponent className="w-3 h-3" style={{ color: display.color }} />
                      {cat.name}
                    </span>
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>

          {/* Type filter */}
          <Select value={filterType} onValueChange={setFilterType}>
            <SelectTrigger className="w-[120px] h-9 bg-background">
              <SelectValue placeholder="Type" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Types</SelectItem>
              <SelectItem value="income">Income</SelectItem>
              <SelectItem value="expense">Expense</SelectItem>
              <SelectItem value="transfer">Transfer</SelectItem>
            </SelectContent>
          </Select>

          {/* Source filter */}
          <Select value={filterSource} onValueChange={setFilterSource}>
            <SelectTrigger className="w-[140px] h-9 bg-background">
              <SelectValue placeholder="Source" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Sources</SelectItem>
              <SelectItem value="bank">
                <span className="flex items-center gap-2">
                  <Landmark className="w-3 h-3" />
                  Bank
                </span>
              </SelectItem>
              <SelectItem value="credit_card">
                <span className="flex items-center gap-2">
                  <CreditCard className="w-3 h-3" />
                  Credit Card
                </span>
              </SelectItem>
            </SelectContent>
          </Select>

          {/* Anomaly filter */}
          {activeAnomalyCount > 0 && (
            <Button
              variant={filterAnomaly ? "default" : "outline"}
              size="sm"
              onClick={() => setFilterAnomaly(!filterAnomaly)}
              className={cn(
                "h-9",
                filterAnomaly
                  ? "bg-amber-500 hover:bg-amber-600 text-white"
                  : "border-amber-500/50 text-amber-600 hover:bg-amber-500/10"
              )}
            >
              <AlertTriangle className="w-4 h-4 mr-1" />
              Anomalies ({activeAnomalyCount})
            </Button>
          )}

          {/* Dashboard links show the narrower set until the filter is cleared. */}
          {classificationOnly ? (
            <Button variant="outline" size="sm" onClick={clearClassification}
              className="h-9 border-amber-500/50 bg-amber-500/10 text-amber-400"
              title="Remove the classification filter">
              Needs classification ({classificationCount}) <X aria-hidden="true" />
            </Button>
          ) : needsReviewCount > 0 && (
            <Button
              variant={filterNeedsReview ? "default" : "outline"}
              size="sm"
              onClick={() => setFilterNeedsReview(!filterNeedsReview)}
              className={cn(
                "h-9",
                filterNeedsReview
                  ? "bg-blue-500 hover:bg-blue-600 text-white"
                  : "border-blue-500/50 text-blue-600 hover:bg-blue-500/10"
              )}
              title="Show transactions with active review flags"
            >
              <AlertCircle className="w-4 h-4 mr-1" />
              Needs Review ({needsReviewCount})
            </Button>
          )}

          {/* Clear filters */}
          {hasFilters && (
            <Button
              variant="ghost"
              size="sm"
              onClick={clearFilters}
              className="h-9 text-muted-foreground"
            >
              <X className="w-4 h-4 mr-1" />
              Clear
            </Button>
          )}

          {/* Selection actions - only show when items selected */}
          {selectedCount > 0 && (
            <div className="flex items-center gap-2 ml-auto pl-4 border-l border-border">
              <span className="text-sm text-muted-foreground">
                {selectedCount} selected
              </span>
              <Button
                variant="secondary"
                size="sm"
                onClick={handleCategorizeSelected}
                disabled={isCategorizing}
              >
                Reprocess Selected
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={clearSelection}
                className="text-muted-foreground"
              >
                Clear
              </Button>
            </div>
          )}
        </div>
      </div>

      {/* Table */}
      <div className="flex-1 overflow-auto p-4">
        <div className="min-h-full rounded-lg border px-5">
          <Table className="text-xs font-normal">
          <TableHeader className="sticky top-0 bg-background z-10">
            <TableRow className="hover:bg-transparent">
              <TableHead className="w-10">
                <div className="flex items-center justify-center">
                  <Checkbox
                    checked={isAllSelected}
                    onCheckedChange={handleSelectAll}
                    aria-label="Select all"
                  />
                </div>
              </TableHead>
              <TableHead className="w-28">Date</TableHead>
              <TableHead>Description</TableHead>
              <TableHead className="w-36 text-right">Amount</TableHead>
              <TableHead className="w-20 text-center">Type</TableHead>
              <TableHead className="w-40 text-center">Category</TableHead>
              <TableHead className="w-28 text-center"><span className="sr-only">Status</span></TableHead>
              <TableHead className="w-20 text-center"><span className="sr-only">Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {filteredTransactions.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={8}
                  className="text-center py-12 text-muted-foreground"
                >
                  {hasFilters
                    ? "No transactions match your filters"
                    : "No transactions yet"}
                </TableCell>
              </TableRow>
            ) : (
              filteredTransactions.map((transaction, index) => {
                const isSelected = selectedIds.includes(transaction.id);

                return (
                  <TableRow
                    key={transaction.id}
                    data-transaction-id={transaction.id}
                    tabIndex={-1}
                    data-selected={isSelected}
                    className={cn(
                      // Zebra striping
                      index % 2 === 1 && "bg-muted/20",
                      // Selected state
                      isSelected && "bg-primary/5",
                      // Hover state
                      "hover:bg-muted/40 transition-colors",
                      // Needs review highlight
                      needsAttention(transaction.reviewReasons) && "bg-amber-500/5",
                      // Anomaly highlight (only for non-dismissed)
                      hasActiveAnomaly(transaction) && "bg-amber-500/5",
                      matchRequest?.id === transaction.id && "outline outline-2 outline-primary -outline-offset-2"
                    )}
                  >
                    {/* Checkbox */}
                    <TableCell className="w-10">
                      <div className="flex items-center justify-center">
                        <Checkbox
                          checked={isSelected}
                          onCheckedChange={() => toggleSelection(transaction.id)}
                          aria-label={`Select ${transaction.description}`}
                        />
                      </div>
                    </TableCell>

                    {/* Date */}
                    <TableCell className="font-mono text-muted-foreground">
                      {format(
                        transaction.date instanceof Date
                          ? transaction.date
                          : new Date(transaction.date),
                        "dd MMM yyyy"
                      )}
                    </TableCell>

                    {/* Description */}
                    <TableCell>
                      <div className="flex flex-col gap-0.5">
                        <span className="text-sm font-medium text-foreground">
                          {transaction.merchant || transaction.description}
                        </span>
                        {transaction.merchant && (
                          <span className="text-xs text-muted-foreground">
                            {transaction.description}
                          </span>
                        )}
                        <div className="flex items-center gap-2 mt-0.5">
                          {transaction.sourceType === "credit_card" && (
                            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                              <CreditCard className="size-3" />
                              {identityText(transaction.cardIssuer)}
                            </span>
                          )}
                          <InternationalTransactionIndicator transaction={transaction} />
                        </div>
                      </div>
                    </TableCell>

                    {/* Amount */}
                    <TableCell className="text-right">
                      <div className="flex items-center justify-end gap-2">
                        <span
                          className={cn(
                            "text-sm font-mono font-semibold tabular-nums",
                            hasRole(transaction, "inflow")
                              ? "text-success"
                              : isExcludedRole(transaction)
                              ? "text-muted-foreground"
                              : "text-foreground"
                          )}
                        >
                          {hasRole(transaction, "inflow") ? "+" : hasRole(transaction, "spend") ? "-" : ""}
                          {formatBilledAmount(Math.abs(transaction.amount), transaction.localCurrency, currency, false)}
                        </span>
                      </div>
                    </TableCell>

                    {/* Type */}
                    <TableCell className="text-center">
                      <span
                        className={cn(
                          "text-xs font-normal",
                          hasRole(transaction, "inflow") && "text-success",
                          hasRole(transaction, "spend") && "text-muted-foreground",
                          isExcludedRole(transaction) && "text-muted-foreground"
                        )}
                      >
                        {transaction.isCredit ? "Credit" : "Debit"}
                      </span>
                    </TableCell>

                    {/* Category */}
                    <TableCell className="text-center">
                      <div className="flex justify-center">
                        <CategoryBadge categoryId={transaction.category.id} className="text-xs font-normal" />
                      </div>
                    </TableCell>

                    {/* Both flags use matching controls; actions live in their popovers. */}
                    <TableCell className="text-center">
                      <TransactionFlags transaction={transaction}
                        onEdit={() => setEditingTransaction(transaction.cloneWith({}))}
                        onShowMatch={showMatchingTransaction} />
                    </TableCell>

                    {/* Edit has its own centered column, independent of flag controls. */}
                    <TableCell>
                      <div className="flex justify-center">
                        <Button variant="ghost" size="sm" onClick={() => setEditingTransaction(transaction.cloneWith({}))}
                          aria-label={`Edit ${transaction.description}`} className="h-7 gap-1 px-2 text-xs font-normal">
                          <Pencil className="size-3" />Edit
                        </Button>

                      </div>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
        </div>
      </div>

      {/* Footer */}
      {editingTransaction && <TransactionEditDialog key={editingTransaction.id} transaction={editingTransaction}
        open mode="saved" onOpenChange={open => { if (!open) setEditingTransaction(null); }}
        onSavedSave={edit => {
          const result = editTransaction(editingTransaction, edit);
          if (result.changed) toast.success('Transaction updated');
          if (result.ruleWarning) toast.warning(result.ruleWarning);
        }} />}
      <div className="border-t border-border bg-muted/20 shrink-0 px-6 py-2 text-sm text-muted-foreground">
        <div className="flex items-center justify-between">
          <span>
            Showing {filteredTransactions.length} of {transactions.length}
          </span>
        </div>
      </div>
    </div>
  );
}

export default function TransactionsPage() {
  return (
    <Suspense fallback={
      <div className="flex-1 flex items-center justify-center">
        <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
      </div>
    }>
      <TransactionsPageContent />
    </Suspense>
  );
}
