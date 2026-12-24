'use client';

import { AlertTriangle, CheckCircle2, XCircle, ChevronDown, ChevronUp, RotateCw } from 'lucide-react';
import type { VerificationReport } from '@/lib/verification/verificationEngine';
import type { Currency } from '@/types';
import { formatBilledAmount } from '@/lib/currencyFormatter';
import { currencyScale, minorUnits } from '@/lib/currencyPrecision';
import { useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { REVIEW_REASONS, type ReviewReasonCount } from '@/lib/review/reviewReasons';
import { balanceExplanation, verificationChecks } from '@/lib/verification/verificationStatus';

interface VerificationSummaryProps {
  report?: VerificationReport;
  currency: Currency;
  baseCurrency?: Currency;
  extractionIncomplete?: boolean;
  // Count of transactions that carry any review reason — the SAME "flagged" definition
  // the rows use (a flag renders when reviewReasons.length > 0). Passed in from the page
  // so the summary's count and the row markers can never disagree. report.rejected alone
  // undercounted: rows also flag for non-rejection reasons (low category confidence,
  // missing fields), and — before rejection was surfaced as a reason — rejected rows
  // flagged nowhere despite being counted here.
  flaggedCount: number;
  blockedCount?: number;
  showFlaggedOnly?: boolean;
  onRecheckTotals?: () => void;
  reasonCounts?: readonly ReviewReasonCount[];
  onToggleFlagged?: () => void;
}

function ComparisonDetail({ label, extracted, expected, currency, baseCurrency }: {
  baseCurrency: Currency;
  label: string;
  extracted: number;
  expected: number;
  currency: Currency;
}) {
  const scale = currencyScale(currency.code);
  const difference = Math.abs(minorUnits(extracted, scale) - minorUnits(expected, scale)) / scale;
  const format = (amount: number) => formatBilledAmount(amount, currency, baseCurrency);
  return (
    <div className="grid gap-1 text-xs pl-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-baseline">
      <span className="text-muted-foreground">{label}</span>
      <div className="text-foreground sm:text-right">
        <span>{format(extracted)} from transactions vs {format(expected)} from summary</span>
        {difference > 0 && <p className="text-destructive">Difference of {format(difference)}</p>}
      </div>
    </div>
  );
}

export function VerificationSummary({ report, currency, baseCurrency = currency, extractionIncomplete = false, flaggedCount, blockedCount = 0, showFlaggedOnly = false, onRecheckTotals, reasonCounts = [], onToggleFlagged }: VerificationSummaryProps) {
  const [isExpanded, setIsExpanded] = useState(false);
  const [showAllReasons, setShowAllReasons] = useState(false);

  const checks = report ? verificationChecks(report) : null;
  const passed = !!checks?.passed && !extractionIncomplete;
  const title = checks?.failed ? 'Verification Failed'
    : !passed || flaggedCount > 0 ? 'Verification Warnings' : 'Verification Passed';

  const ccReport = report?.ccAggregate ?? null;

  // Don't show anything if verification passed cleanly and no rows need attention.
  if (passed && flaggedCount === 0 && !onRecheckTotals) {
    return null;
  }

  // Keep each check with its evidence, then prioritize failures, warnings and passes.
  // Equal-severity checks retain balance / transaction / review order.
  const sections: { id: string; priority: number; content: ReactNode }[] = [];
  const priority = (status: 'matched' | 'mismatch' | 'unavailable') => status === 'mismatch' ? 0 : status === 'unavailable' ? 1 : 2;
  const status = (value: 'matched' | 'mismatch' | 'unavailable') => (
    <span className={value === 'matched' ? 'text-green-500' : value === 'mismatch' ? 'text-red-500' : 'text-amber-500'}>
      {value === 'matched' ? 'Matched' : value === 'mismatch' ? 'Mismatch' : 'Not verified'}
    </span>
  );
  if (!checks) {
    sections.push({ id: 'source', priority: 1, content: <>
      <div className="flex items-center justify-between gap-3"><span className="font-medium">Source verification</span>{status('unavailable')}</div>
      <p className="text-xs text-amber-600 dark:text-amber-400">Source verification is unavailable for this review.</p>
    </> });
  }
  if (checks && report) {
    sections.push({ id: 'balance', priority: priority(checks.balance), content: <>
      <div className="flex items-center justify-between gap-3">
        <span className="font-medium">{ccReport ? 'Balance Match' : 'Reconciliation'}</span>{status(checks.balance)}
      </div>
      {checks.balance === 'mismatch' && (ccReport
        ? ccReport.statementTotals.computedTotalDue !== undefined && ccReport.statementTotals.statementTotalDue !== undefined &&
          <ComparisonDetail baseCurrency={baseCurrency} label="Total Due" extracted={ccReport.statementTotals.computedTotalDue} expected={ccReport.statementTotals.statementTotalDue} currency={currency} />
        : report.reconciliation.computed !== undefined && report.reconciliation.fromStatement !== undefined &&
          <ComparisonDetail baseCurrency={baseCurrency} label="Closing Balance" extracted={report.reconciliation.computed} expected={report.reconciliation.fromStatement} currency={currency} />)}
      {checks.balance === 'unavailable' && <p className="text-xs text-amber-600 dark:text-amber-400">
        Balance not verified. {balanceExplanation(report)}
      </p>}
    </> });
    if (ccReport && checks.transactions) {
      sections.push({ id: 'transactions', priority: priority(checks.transactions), content: <>
        <div className="flex items-center justify-between gap-3"><span className="font-medium">Transaction Match</span>{status(checks.transactions)}</div>
        {ccReport.transactionSums.statementDebits !== undefined && <ComparisonDetail baseCurrency={baseCurrency} label="Total Debits" extracted={ccReport.transactionSums.totalDebits} expected={ccReport.transactionSums.statementDebits} currency={currency} />}
        {ccReport.transactionSums.statementPayments !== undefined && <ComparisonDetail baseCurrency={baseCurrency} label="Payments & Credits" extracted={ccReport.transactionSums.totalCredits} expected={ccReport.transactionSums.statementPayments} currency={currency} />}
        {(ccReport.transactionSums.comparisonIssue || checks.transactions === 'unavailable') && (
          <p className="text-xs text-amber-600 dark:text-amber-400">
            {ccReport.transactionSums.comparisonIssue ?? 'Transaction totals could not be verified.'}
          </p>
        )}
      </> });
    }
  }
  if (flaggedCount > 0) {
    sections.push({ id: 'review', priority: 1, content: <>
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
          <span className="font-medium">Flagged Transactions</span>
          <div className="ml-auto flex items-baseline gap-3">
            {onToggleFlagged && <Button variant="outline" size="sm" aria-pressed={showFlaggedOnly} onClick={onToggleFlagged}>
              {showFlaggedOnly ? 'Show all transactions' : 'Show flagged transactions'}
            </Button>}
            <span className="text-amber-500 tabular-nums">{flaggedCount}</span>
          </div>
        </div>
        {blockedCount > 0 && <p className="text-xs text-destructive">
          {blockedCount} of these transactions require{blockedCount === 1 ? 's' : ''} correction before import.
        </p>}
        {reasonCounts.length > 0 && <p className="text-xs text-muted-foreground">A transaction may have multiple flags.</p>}
        {reasonCounts.length > 0 && <>
          <dl aria-label="Review reasons" className="space-y-2">
            {(showAllReasons ? reasonCounts : reasonCounts.slice(0, 3)).map(({ reason, count }) => (
              <div key={reason} className="flex items-baseline justify-between gap-4">
                <dt className="min-w-0">
                  <span className={REVIEW_REASONS[reason].severity === 'hard' ? 'text-destructive' : 'text-amber-600 dark:text-amber-400'}>{REVIEW_REASONS[reason].label}</span>
                  {REVIEW_REASONS[reason].severity === 'hard' && <span className="ml-2 text-xs text-muted-foreground">Correction required</span>}
                </dt>
                <dd className="shrink-0 tabular-nums">{count}</dd>
              </div>
            ))}
          </dl>
          {reasonCounts.length > 3 && <Button variant="ghost" size="sm" aria-expanded={showAllReasons}
            onClick={() => setShowAllReasons(value => !value)}>
            {showAllReasons ? 'Show fewer' : `Show all reasons (${reasonCounts.length})`}
            {showAllReasons ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
          </Button>}
        </>}
    </> });
  }

  return (
    <section aria-label="Statement verification" className="w-[80vw] mx-auto mt-4 border rounded-lg bg-muted/30">
      {/* Clickable Header */}
      <button
        type="button"
        className="flex w-full items-center justify-between p-4 text-left hover:bg-muted/50 transition-colors"
        onClick={() => setIsExpanded(!isExpanded)}
        aria-expanded={isExpanded}
      >
        <div className="flex items-center gap-2">
          {passed && flaggedCount === 0 ? (
            <CheckCircle2 className="h-4 w-4 text-green-500" aria-hidden="true" />
          ) : !checks?.failed ? (
            <AlertTriangle className="h-4 w-4 text-amber-500" aria-hidden="true" />
          ) : (
            <XCircle className="h-4 w-4 text-red-500" aria-hidden="true" />
          )}
          <span className="font-medium text-sm">
            {title}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {isExpanded ? (
            <ChevronUp className="h-4 w-4" />
          ) : (
            <ChevronDown className="h-4 w-4" />
          )}
        </div>
      </button>

      {extractionIncomplete && <p className="px-4 pb-3 text-xs text-amber-600 dark:text-amber-400">
        These checks cover only the recovered transactions. The complete statement could not be verified.
      </p>}
      {onRecheckTotals && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 pb-3">
          <p className="text-xs text-muted-foreground">Totals update automatically. Source checks are from extraction.</p>
          <TooltipProvider delayDuration={200}>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button type="button" variant="ghost" size="icon" onClick={onRecheckTotals}
                  aria-label="Recheck totals">
                  <RotateCw className="h-4 w-4" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Recheck totals</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
      )}

      {/* Expandable Content */}
      {isExpanded && (
        <div className="px-4 pb-4 text-sm border-t border-border/40">
          <div className="divide-y divide-border/40">
            {sections.sort((a, b) => a.priority - b.priority).map(section => (
              <div key={section.id} data-verification-section={section.id} className="space-y-2 py-3">{section.content}</div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
