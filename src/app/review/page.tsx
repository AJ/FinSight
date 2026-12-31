"use client";

import { debugLog, debugSensitive } from '@/lib/utils/debug';
import { CARD_IDENTIFICATION_WARNING } from '@/lib/parsers/contracts';

import { useCallback, useEffect, useState, useSyncExternalStore, useRef, useMemo } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ArrowLeft, CheckCircle, Loader2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Transaction } from "@/types";
import { useTransactionStore } from "@/lib/store/transactionStore";
import { useCreditCardStore } from "@/lib/store/creditCardStore";
import { useSettingsStore } from "@/lib/store/settingsStore";
import { VerificationSummary } from "@/components/upload/VerificationSummary";
import { reviewSessionRepository } from "@/lib/review/reviewSessionRepository";
import { buildReviewFlagChange, countReviewReasons, hasHardReason, needsAttention, refreshReviewDuplicateFlags } from "@/lib/review/reviewReasons";
import type { ReviewSessionPayload } from "@/lib/pipelines/types";
import { finalizeReviewImport } from "@/lib/pipelines/postReviewPipeline";
import { ReviewTransactionRow } from "@/components/review/ReviewTransactionRow";
import { ReviewEditDialog } from "@/components/review/ReviewEditDialog";
import { toast } from "sonner";
import { recheckReviewTotals, reviewWarningsAfterTotalsRecheck } from '@/lib/review/recheckReviewTotals';
import { getExtractionFailures, extractionRecoveryInstruction } from '@/lib/review/extractionFailures';

// useSyncExternalStore plumbing for the review session, which lives in sessionStorage — a
// browser-only store. subscribe is a no-op because the session never emits change
// notifications. The page caches the initial session; accepted edits are persisted below.
// getServerSnapshot returns null so SSR HTML and the client's hydration render agree (both
// render "Loading…"), avoiding the hydration mismatch a useState initializer would cause.
function subscribeNoop(): () => void {
  return () => {};
}
function getServerSessionNull(): ReviewSessionPayload | null {
  return null;
}

export default function ReviewPage() {
  const router = useRouter();
  // getSnapshot caches the single load in a ref so repeated calls return a stable reference
  // (required by useSyncExternalStore) and so a re-visit after re-upload doesn't serve a
  // stale session (the ref resets on remount).
  const sessionCacheRef = useRef<ReviewSessionPayload | null | undefined>(undefined);
  const getSession = useCallback((): ReviewSessionPayload | null => {
    if (sessionCacheRef.current === undefined) {
      const t0 = performance.now();
      sessionCacheRef.current = reviewSessionRepository.load();
      debugLog({ file: 'app/review/page.tsx', method: 'ReviewPage' }, `[Review] session.load: ${Math.round(performance.now() - t0)}ms (${sessionCacheRef.current?.transactions.length ?? 0} txns)`);
    }
    return sessionCacheRef.current;
  }, []);
  const session = useSyncExternalStore(subscribeNoop, getSession, getServerSessionNull);

  const [pendingTransactions, setPendingTransactions] = useState<Transaction[] | null>(null);
  // mounted is false during SSR and the first hydration render, then true on the client. We
  // read it via useSyncExternalStore (server snapshot false, client snapshot true) rather than
  // setState-in-an-effect: it gives the same hydration-safe behavior without tripping the
  // set-state-in-effect rule, and reuses the session's no-op subscribe.
  const mounted = useSyncExternalStore(subscribeNoop, () => true, () => false);
  // Seed the editable working copy once mounted (client-only). Gating on `mounted` lets us
  // distinguish "still loading / hydrating" from "loaded, but no session": a restored /review
  // tab whose sessionStorage was wiped (browser/system restart, or a stale deep link) resolves
  // to session === null, and we seed [] so the redirect below can fire — previously it stayed
  // null forever and the page hung on the loading screen.
  if (mounted && pendingTransactions === null) {
    setPendingTransactions(session?.transactions ?? []);
  }
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showUnsavedModal, setShowUnsavedModal] = useState(false);
  const [showFlaggedOnly, setShowFlaggedOnly] = useState(false);
  const addTransactions = useTransactionStore((state) => state.addTransactions);
  const addCCStatement = useCreditCardStore((state) => state.addStatement);
  const currency = useSettingsStore((state) => state.currency);
  const [totalsRecheck, setTotalsRecheck] = useState(0);
  const verificationReport = useMemo(() => {
    // A manual recheck invalidates this memo; ordinary updates follow the row reference.
    void totalsRecheck;
    return session && pendingTransactions
      ? recheckReviewTotals(session, pendingTransactions) ?? null
      : session?.verificationReport ?? null;
  }, [session, pendingTransactions, totalsRecheck]);
  const canRecheckTotals = !!session?.statementSummary && !!session.verificationReport;
  const failedChunkCount = session?.sourceMetadata?.failedChunks?.length ?? 0;
  const extractionFailures = getExtractionFailures(session);
  const extractionIncomplete = extractionFailures.length > 0;

  const editingTransaction = pendingTransactions?.find((t) => t.id === editingId) ?? null;
  // Commit gate (spec §6.1): blocked while any transaction carries an unresolved
  // hard review reason. Hard reasons are staging-only and resolved via the edit
  // dialog's validate-before-save before they can reach commit.
  const unresolvedCount = pendingTransactions?.filter((t) => hasHardReason(t.reviewReasons)).length ?? 0;
  // "Flagged" = any row needing attention (reviewReasons.length > 0). One definition,
  // shared with the row markers and the VerificationSummary count.
  const flaggedTransactions = pendingTransactions?.filter((t) => needsAttention(t.reviewReasons)) ?? [];
  const flaggedCount = flaggedTransactions.length;
  const reasonCounts = countReviewReasons(flaggedTransactions);
  const visibleTransactions = showFlaggedOnly ? flaggedTransactions : pendingTransactions;

  const handleReviewFlagChange = useCallback((dismiss: boolean, expected: Transaction) => {
    const current = pendingTransactions?.find(row => row.id === expected.id);
    if (current !== expected) throw new Error('This transaction changed. Reopen its flag to review the current details.');
    const updated = buildReviewFlagChange(current, dismiss, 'import');
    setPendingTransactions(rows => rows?.map(row => row === current ? updated : row) ?? rows);
  }, [pendingTransactions]);

  const handleEditSave = useCallback(
    (id: string, updates: Record<string, unknown>) => {
      const t0 = performance.now();
      setPendingTransactions((prev) => {
        const before = prev?.find(row => row.id === id);
        if (!prev || !before) return prev;
        const after = before.cloneWith(updates);
        return refreshReviewDuplicateFlags(prev.map(row => row === before ? after : row), before, after);
      });
      debugLog({ file: 'app/review/page.tsx', method: 'ReviewPage' }, `[Review] editSave: ${Math.round(performance.now() - t0)}ms`);
    },
    [],
  );

  const handleStartEdit = useCallback((id: string) => {
    const t0 = performance.now();
    setEditingId(id);
    queueMicrotask(() => debugLog({ file: 'app/review/page.tsx', method: 'ReviewPage' }, `[Review] startEdit: ${Math.round(performance.now() - t0)}ms`));
  }, []);

  const handleCloseEdit = useCallback(() => {
    setEditingId(null);
  }, []);

  const handleDeleteTransaction = useCallback((id: string) => {
    const t0 = performance.now();
    setPendingTransactions((prev) => {
      const removed = prev?.find(row => row.id === id);
      return prev && removed ? refreshReviewDuplicateFlags(prev.filter(row => row !== removed), removed) : prev;
    });
    debugLog({ file: 'app/review/page.tsx', method: 'ReviewPage' }, `[Review] delete: ${Math.round(performance.now() - t0)}ms`);
  }, []);

  // Persist accepted working-copy changes, not unsaved dialog edits. A reload must
  // preserve user decisions rather than restore the pre-review classifications.
  useEffect(() => {
    if (session && pendingTransactions !== null &&
        (pendingTransactions !== session.transactions || verificationReport !== session.verificationReport)) {
      reviewSessionRepository.save({ ...session, transactions: pendingTransactions,
        verificationReport: verificationReport ?? undefined,
        warnings: verificationReport ? reviewWarningsAfterTotalsRecheck(session, verificationReport) : session.warnings });
    }
  }, [session, pendingTransactions, verificationReport]);

  // Redirect to the dashboard if there is nothing to review once the session has resolved
  // (null or empty). This now covers the restored-tab / stale-deep-link case where
  // sessionStorage is gone: pendingTransactions seeds to [] and we leave instead of hanging.
  useEffect(() => {
    if (pendingTransactions !== null && pendingTransactions.length === 0 && !extractionIncomplete) {
      router.push("/");
    }
  }, [pendingTransactions, router, extractionIncomplete]);

  // Loading state: until mounted (SSR + hydration) and until the session has been seeded.
  if (!mounted || pendingTransactions === null) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const handleConfirmImport = () => {
    if (editingId) {
      setShowUnsavedModal(true);
      return;
    }

    void proceedWithImport();
  };

  const proceedWithImport = async () => {
    if (pendingTransactions.length === 0) {
      alert("No transactions to import!");
      return;
    }

    const t0 = performance.now();
    try {
      const result = await finalizeReviewImport(pendingTransactions, {
        addTransactions,
        addCreditCardStatement: addCCStatement,
        addBankSummary: useTransactionStore.getState().addBankSummary,
      });
      debugLog({ file: 'app/review/page.tsx', method: 'proceedWithImport' }, `[Review] import: ${Math.round(performance.now() - t0)}ms`);
      if (result.skippedCount) {
        toast.warning(`${result.importedCount} added · ${result.skippedCount} skipped as possible duplicates`);
      }
      if (result.ruleWarning) toast.warning('Statement imported successfully.', { description: result.ruleWarning });
      router.push("/dashboard");
    } catch (error) {
      if (error instanceof DOMException && error.name === 'QuotaExceededError') {
        debugSensitive({ file: 'app/review/page.tsx', method: 'proceedWithImport' }, 'Browser rejected the import save', error);
        toast.error('The statement was not fully saved due to a browser error. Its storage limit may have been reached.', {
          description: 'Some transactions may already have been saved. Check Transactions before retrying to avoid duplicates.',
        });
      } else {
        toast.error(error instanceof Error ? error.message : "Import failed. Your review remains available.");
      }
    }
  };

  const handleCancel = () => {
    const t0 = performance.now();
    reviewSessionRepository.clear();
    debugLog({ file: 'app/review/page.tsx', method: 'handleCancel' }, `[Review] cancel: ${Math.round(performance.now() - t0)}ms`);
    router.push("/");
  };

  return (
    <div className="min-h-screen bg-background w-full max-w-[100vw]">
      {/* Header */}
      <div className="border-b">
        <div className="container mx-auto px-4 py-6">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-4">
              <Button variant="outline" size="icon" onClick={handleCancel}>
                <ArrowLeft className="w-4 h-4" />
              </Button>
              <div>
                <h1 className="text-3xl font-bold">Review Transactions</h1>
                <p className="text-sm text-muted-foreground" suppressHydrationWarning>
                  Review and edit before importing •{" "}
                  {pendingTransactions.length} transactions
                  {unresolvedCount > 0 && (
                    <span className="text-amber-600 dark:text-amber-400 ml-2">
                      • {unresolvedCount} need{unresolvedCount === 1 ? "s" : ""} resolution
                    </span>
                  )}
                </p>
              </div>
            </div>

            <div className="flex gap-2">
              <Button variant="outline" onClick={handleCancel}>
                Cancel
              </Button>
              <Button onClick={handleConfirmImport} disabled={unresolvedCount > 0 || extractionIncomplete}
                aria-describedby={extractionIncomplete ? 'incomplete-extraction-notice' : undefined}>
                <CheckCircle className="w-4 h-4 mr-2" />
                Confirm & Import
              </Button>
            </div>
          </div>
        </div>
      </div>

      {extractionIncomplete && (
        <div className="w-[80vw] mx-auto py-4">
          <Alert variant="destructive" id="incomplete-extraction-notice">
            <AlertTitle>Extraction incomplete</AlertTitle>
            <AlertDescription>
              {failedChunkCount > 0 && session?.format === 'pdf'
                ? 'FinSight could not extract all transactions from this statement. This import cannot be saved.'
                : 'Source data could not be read reliably, so this import cannot be saved.'}
              {' '}Recovered rows are shown below for inspection.
              {' '}{extractionRecoveryInstruction(session?.format ?? 'pdf')}
              <details className="mt-2">
                <summary className="cursor-pointer underline underline-offset-4">Show extraction issues ({extractionFailures.length})</summary>
                <ul className="mt-2 list-disc space-y-1 pl-5 break-words">
                  {extractionFailures.map((failure, index) => (
                    <li key={index}><strong>{failure.location}:</strong> {failure.reason}</li>
                  ))}
                </ul>
              </details>
            </AlertDescription>
          </Alert>
        </div>
      )}

      {session?.warnings.includes(CARD_IDENTIFICATION_WARNING) && (
        <div className="w-[80vw] mx-auto pb-4">
          <Alert className="border-amber-500/30 bg-amber-500/5">
            <AlertTitle className="text-amber-500">Card identification incomplete</AlertTitle>
            <AlertDescription>{CARD_IDENTIFICATION_WARNING}</AlertDescription>
          </Alert>
        </div>
      )}

      {session?.warnings.some(warning => warning.startsWith('Rewards extraction')) && (
        <div className="w-[80vw] mx-auto pb-4">
          <Alert className="border-amber-500/30 bg-amber-500/5">
            <AlertTitle className="text-amber-500">Rewards extraction</AlertTitle>
            <AlertDescription>
              <ul className="list-disc space-y-1 pl-5">
                {[...new Set(session.warnings.filter(warning => warning.startsWith('Rewards extraction')))].map(warning => (
                  <li key={warning}>{warning.replace(/^Rewards extraction(?::| had issues:)\s*/, '')}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        </div>
      )}

      {/* Verification Summary */}
      {(verificationReport || flaggedCount > 0) && (
        <div className="w-[80vw] mx-auto pb-4">
          <VerificationSummary report={verificationReport ?? undefined} currency={session?.currency ?? currency}
            baseCurrency={currency} extractionIncomplete={extractionIncomplete} flaggedCount={flaggedCount} blockedCount={unresolvedCount}
            showFlaggedOnly={showFlaggedOnly} reasonCounts={reasonCounts} onToggleFlagged={() => setShowFlaggedOnly(value => !value)}
            onRecheckTotals={canRecheckTotals ? () => {
              setTotalsRecheck(value => value + 1);
              toast.success('Totals rechecked against the statement summary. Source-text checks were not rerun.');
            } : undefined} />
        </div>
      )}

      {/* Transactions Table */}
      <div className="flex justify-center pb-4">
        <div className="w-[80vw] mx-auto pb-4">
          {showFlaggedOnly && <div className="mb-3 flex flex-wrap items-center justify-end gap-3 text-sm">
            <span>{flaggedCount ? 'Showing flagged transactions' : 'No flagged transactions'}</span>
            <Button variant="outline" size="sm" onClick={() => setShowFlaggedOnly(false)}>Show all transactions</Button>
          </div>}
          <div className="rounded-lg border">
            <Table className="text-base">
              <TableHeader>
                <TableRow>
                  <TableHead className="w-[8%] text-center">Date</TableHead>
                  <TableHead>Description</TableHead>
                  <TableHead className="w-[8%] text-right pr-2">Amount</TableHead>
                  <TableHead className="w-[5%] text-center">Type</TableHead>
                  <TableHead className="w-[8%] text-center">Subtype</TableHead>
                  <TableHead className="w-[15%] text-center">Category</TableHead>
                  <TableHead className="w-[5%] text-center">Actions</TableHead>
                </TableRow>
              </TableHeader>
            <TableBody>
              {visibleTransactions?.map((transaction) => (
                <ReviewTransactionRow
                  key={transaction.id}
                  transaction={transaction}
                  currency={currency}
                  onEdit={handleStartEdit}
                  onDelete={handleDeleteTransaction}
                  onReviewFlagChange={handleReviewFlagChange}
                />
              ))}
              {showFlaggedOnly && flaggedCount === 0 && <TableRow><TableCell colSpan={7} className="text-center text-muted-foreground">No flagged transactions.</TableCell></TableRow>}
            </TableBody>
          </Table>
          </div>
        </div>
      </div>

      {/* Edit Dialog */}
      <ReviewEditDialog
        key={editingId}
        transaction={editingTransaction}
        open={editingId !== null}
        onOpenChange={(open) => {
          if (!open) handleCloseEdit();
        }}
        onSave={handleEditSave}
      />

      {/* Unsaved Changes Modal */}
      <Dialog open={showUnsavedModal} onOpenChange={setShowUnsavedModal}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Unsaved Changes</DialogTitle>
            <DialogDescription>
              You have unsaved edits. What would you like to do?
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button
              variant="outline"
              onClick={() => {
                setShowUnsavedModal(false);
              }}
            >
              Cancel
            </Button>
            <Button
              variant="outline"
              onClick={() => {
                setEditingId(null);
                setShowUnsavedModal(false);
              }}
            >
              Discard Changes
            </Button>
            <Button
              onClick={() => {
                setEditingId(null);
                setShowUnsavedModal(false);
                void proceedWithImport();
              }}
            >
              Save & Continue
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
