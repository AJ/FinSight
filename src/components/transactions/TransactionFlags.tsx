"use client";

import { useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertCircle, AlertTriangle, ChevronDown, ChevronUp, Undo2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import type { Transaction } from '@/models/Transaction';
import { AnomalyType } from '@/models/AnomalyType';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { activeAnomalyTypes, duplicateConcernIsActive, hasDuplicateConcern, knownReviewReasons,
  hasActiveAnomaly, reviewFlagDismissalError, reviewReasonHint, REVIEW_REASONS, sortedForDisplay,
  type ReviewReason } from '@/lib/review/reviewReasons';
import { ANOMALY_LABELS } from '@/lib/anomaly';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';
import { formatDate } from '@/lib/dateFormatter';
import { formatCurrency } from '@/lib/currencyFormatter';
import { findDuplicateMatches } from '@/lib/anomaly/detector';
import { classificationExplanation, classificationGuidance, needsSavedClassification } from '@/lib/review/savedClassification';

interface TransactionFlagsProps {
  transaction: Transaction;
  onEdit: () => void;
  onShowMatch: (id: string) => void;
}

const notificationStyle = {
  background: 'var(--popover)', color: 'var(--popover-foreground)',
  borderColor: 'var(--border)', fontFamily: 'inherit',
};

/** Identical hierarchy, state label and contextual footer actions for both flags. */
function FlagDetails({ label, heading, dismissed, requiresEdit = false, onAction, onEdit, error, actionLabel, explanation: customExplanation, onCloseAutoFocus, children }: {
  heading?: string;
  onCloseAutoFocus?: (event: Event) => void;
  label: string; dismissed: boolean; requiresEdit?: boolean; onAction: () => void; onEdit: () => void;
  error: string | null; actionLabel?: string; explanation?: string; children: ReactNode;
}) {
  const explanation = customExplanation ?? (requiresEdit
    ? 'This transaction contains missing or invalid fields. Correct them in Edit transaction before dismissing the flag.'
    : dismissed ? 'This flag is dismissed. Restore it to bring it back to your attention.'
      : 'Check the details below. If the transaction is correct, dismiss this flag. Dismissal does not change the transaction or reverify the statement.');
  return (
    <PopoverContent onCloseAutoFocus={onCloseAutoFocus} align="end" className="w-80 max-w-[calc(100vw-2rem)] max-h-[var(--radix-popover-content-available-height)] overflow-y-auto space-y-3 whitespace-normal text-sm"
      aria-label={`${label} details`}>
      <div className="flex items-center justify-between gap-3">
        <h3 className={cn("font-semibold", heading && 'text-amber-400')}>{heading ?? label}</h3>
        <span className="text-xs text-muted-foreground">{dismissed ? 'Dismissed' : 'Active'}</span>
      </div>
      <p className="text-muted-foreground">{explanation}</p>
      {children}
      {error && <p role="alert" className="text-destructive">{error}</p>}
      <div className="flex justify-end gap-2 border-t border-border pt-3">
        {!dismissed && !requiresEdit && (
          <Button size="sm" variant="outline" onClick={onEdit}>Edit transaction</Button>
        )}
        <Button size="sm" variant="outline" onClick={onAction}>
          {requiresEdit ? 'Edit transaction' : dismissed ? 'Restore' : actionLabel ?? 'Dismiss'}
        </Button>
      </div>
    </PopoverContent>
  );
}

/** Store-independent presentation: staging and saved callers own their mutations. */
export function ReviewFlag({ transaction, onEdit, onChange, children, context = 'saved', hiddenReasons = [] }: {
  transaction: Transaction; onEdit: () => void;
  onChange: (dismiss: boolean, expected: Transaction) => void; context?: 'saved' | 'import';
  children?: ReactNode; hiddenReasons?: readonly ReviewReason[];
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reasons = sortedForDisplay(knownReviewReasons(transaction).filter(reason => !hiddenReasons.includes(reason)));
  const dismissed = !reasons.some(reason => transaction.reviewReasons.includes(reason));
  if (!reasons.length) return null;
  const requiresEdit = reviewFlagDismissalError(transaction, context) !== null;
  const classification = context === 'saved' && needsSavedClassification(transaction);
  const details = classification ? reasons.filter(reason => reason !== 'classification_unresolved') : reasons;
  return (
    <Popover open={open} onOpenChange={next => { setOpen(next); setError(null); }}>
      <PopoverTrigger asChild>
        <Badge asChild variant="outline" className={cn('font-normal cursor-pointer hover:bg-amber-500/15',
          dismissed ? 'text-muted-foreground border-border hover:bg-muted' : 'text-amber-600 dark:text-amber-400 border-amber-500/30 bg-amber-500/10')}>
          <button type="button" aria-label={`Review flags for ${transaction.description}`}>
            <span role="img" aria-label={`Review issues — ${reasons.map(reason => REVIEW_REASONS[reason].label).join('; ')}`}
              className={dismissed ? 'text-muted-foreground' : requiresEdit ? 'text-red-500' : 'text-amber-500'}><AlertCircle className="size-3" /></span>
            <span className={dismissed ? 'line-through' : undefined}>Review</span>
            {dismissed && <Undo2 className="size-3" />}
          </button>
        </Badge>
      </PopoverTrigger>
      <FlagDetails label="Review" dismissed={dismissed} requiresEdit={!dismissed && requiresEdit} error={error}
        heading={classification ? 'Classification needed' : undefined}
        explanation={classification ? classificationExplanation(transaction) : undefined}
        onEdit={() => { setOpen(false); onEdit(); }} onAction={() => {
          if (!dismissed && requiresEdit) { setOpen(false); onEdit(); return; }
          try { onChange(!dismissed, transaction); setError(null); }
          catch (cause) { setError(cause instanceof Error ? cause.message : 'The flag could not be updated.'); }
        }}>
        {classification ? <p>{classificationGuidance(transaction)}</p>
          : transaction.classificationIssue && <p className="break-words text-muted-foreground">{transaction.classificationIssue.message}</p>}
        {children}
        {details.length > 0 && <ul className="list-disc space-y-2 pl-4">
          {details.map(reason => <li key={reason}>
            <p className="font-medium">{REVIEW_REASONS[reason].label}</p>
            <p className="mt-1 text-muted-foreground">{reviewReasonHint(reason)}</p>
            {(reason === 'date_interpretation_uncertain' || reason === 'date_mismatch') && <dl className="mt-2 space-y-1 text-muted-foreground">
              <div><dt className="inline">Printed date: </dt><dd className="inline">{transaction.sourceDateText ?? 'Source date text unavailable'}</dd></div>
              <div><dt className="inline">Interpreted date: </dt><dd className="inline">{formatDate(transaction.date)}</dd></div>
              <div><dt className="inline">Date check: </dt><dd className="inline">{reason === 'date_mismatch' ? 'Mismatch' : 'Inconclusive'}</dd></div>
            </dl>}
          </li>)}
        </ul>}
      </FlagDetails>
    </Popover>
  );
}

/** Independent flag details/actions; neither dismissing nor restoring edits financial fields. */
export function TransactionFlags({ transaction, onEdit, onShowMatch }: TransactionFlagsProps) {
  const [open, setOpen] = useState<'anomaly' | 'duplicate' | null>(null);
  const navigatingToMatch = useRef(false);
  const [moreMatchesOpen, setMoreMatchesOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reviewChange = useTransactionStore(state => state.setReviewFlagDismissed);
  const dismissAnomaly = useTransactionStore(state => state.dismissAnomaly);
  const restoreAnomaly = useTransactionStore(state => state.restoreAnomaly);
  const setDuplicateConcernDismissed = useTransactionStore(state => state.setDuplicateConcernDismissed);
  // Only the open duplicate panel needs the full ledger. Closed row controls do
  // not subscribe to it or repeat a scan for every rendered transaction.
  const duplicateLedger = useTransactionStore(state => open === 'duplicate' ? state.transactions : null);
  const duplicateMatches = useMemo(() => duplicateLedger
    ? findDuplicateMatches(transaction, duplicateLedger) : [], [duplicateLedger, transaction]);
  const duplicateConcern = hasDuplicateConcern(transaction);
  const duplicateActive = duplicateConcernIsActive(transaction);
  const otherAnomalyTypes = (transaction.anomalyTypes ?? []).filter(type => type !== AnomalyType.Duplicate);
  const otherAnomalyActive = transaction.anomalyTypes?.length
    ? activeAnomalyTypes(transaction).some(type => type !== AnomalyType.Duplicate)
    : hasActiveAnomaly(transaction);
  const showOtherAnomaly = Boolean(transaction.isAnomaly && (otherAnomalyTypes.length || !transaction.anomalyTypes?.length));
  const frequencyPeriod = transaction.anomalyDetails?.frequencyPeriod;
  const frequencyLabel = frequencyPeriod === '7d' ? '7 days' : frequencyPeriod === '24h' ? '24 hours' : 'the detected period';

  function change(kind: 'anomaly' | 'review', dismiss: boolean, offerUndo = true, expected = transaction) {
    setError(null);
    try {
      if (kind === 'anomaly') {
        if (dismiss) dismissAnomaly(transaction.id, expected, duplicateConcern);
        else restoreAnomaly(transaction.id, expected, duplicateConcern);
      } else reviewChange(transaction.id, dismiss, expected, ['fingerprint_collision']);
      const afterAction = useTransactionStore.getState().transactions.find(row => row.id === transaction.id);
      toast.success(`${kind === 'anomaly' ? 'Anomaly' : 'Review flag'} ${dismiss ? 'dismissed' : 'restored'}`, {
        position: 'top-right',
        style: notificationStyle,
        actionButtonStyle: { background: 'var(--primary)', color: 'var(--primary-foreground)' },
        ...(offerUndo && afterAction ? { action: { label: 'Undo', onClick: () => change(kind, !dismiss, false, afterAction) } } : {}),
      });
      return null;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'The flag could not be updated. Please try again.';
      setError(message);
      // Also visible when an Undo runs after its row was filtered out or unmounted.
      toast.error(message, { position: 'top-right', style: notificationStyle });
      return message;
    }
  }

  function changeDuplicate(dismiss: boolean, offerUndo = true, expected = transaction) {
    setError(null);
    try {
      setDuplicateConcernDismissed(transaction.id, dismiss, expected);
      const afterAction = useTransactionStore.getState().transactions.find(row => row.id === transaction.id);
      toast.success(`Potential duplicate ${dismiss ? 'acknowledged' : 'restored'}`, {
        position: 'top-right', style: notificationStyle,
        actionButtonStyle: { background: 'var(--primary)', color: 'var(--primary-foreground)' },
        ...(offerUndo && afterAction ? { action: { label: 'Undo', onClick: () => changeDuplicate(!dismiss, false, afterAction) } } : {}),
      });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'The duplicate concern could not be updated. Please try again.';
      setError(message);
      toast.error(message, { position: 'top-right', style: notificationStyle });
    }
  }

  function anomalyTrigger(dismissed: boolean) {
    const label = 'Anomaly';
    return (
      <PopoverTrigger asChild>
        <Badge asChild variant="outline" className={cn('font-normal cursor-pointer hover:bg-amber-500/15',
          dismissed ? 'text-muted-foreground border-border hover:bg-muted' : 'text-amber-600 dark:text-amber-400 border-amber-500/30 bg-amber-500/10')}>
          <button type="button" aria-label={`${label} flags for ${transaction.description}`}
            title={dismissed ? `${label} dismissed — open to restore` : `View ${label.toLowerCase()} details`}>
            <AlertTriangle className="size-3" />
            <span className={dismissed ? 'line-through' : undefined}>{label}</span>
            {dismissed && <Undo2 className="size-3" />}
          </button>
        </Badge>
      </PopoverTrigger>
    );
  }

  function setPopover(kind: 'anomaly' | 'duplicate', next: boolean) {
    setOpen(next ? kind : null);
    setMoreMatchesOpen(false);
    setError(null);
  }

  return (
    <div className="flex flex-col items-center gap-1 whitespace-nowrap">
      {duplicateConcern && (
        <Popover open={open === 'duplicate'} onOpenChange={next => setPopover('duplicate', next)}>
          <PopoverTrigger asChild>
            <Badge asChild variant="outline" className={cn('font-normal cursor-pointer hover:bg-amber-500/15',
              duplicateActive ? 'border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400'
                : 'border-border text-muted-foreground hover:bg-muted')}>
              <button type="button" aria-label={`Potential duplicate for ${transaction.description}`}>
                <AlertCircle className="size-3" />
                <span className={duplicateActive ? undefined : 'line-through'}>Duplicate</span>
                {!duplicateActive && <Undo2 className="size-3" />}
              </button>
            </Badge>
          </PopoverTrigger>
          <FlagDetails onCloseAutoFocus={event => {
            // Let the page focus the chosen row instead of returning to the badge.
            if (navigatingToMatch.current) event.preventDefault();
            navigatingToMatch.current = false;
          }} label="Potential duplicate" dismissed={!duplicateActive} error={error}
            actionLabel="I've checked this" explanation={duplicateActive
              ? 'Compare these transactions before acknowledging this warning. Acknowledgement does not delete any transaction.'
              : 'You acknowledged this concern. Restore it if you want to review it again.'}
            onEdit={() => { setOpen(null); onEdit(); }} onAction={() => changeDuplicate(duplicateActive)}>
            <div className="space-y-3 whitespace-normal">
              <div className="space-y-2 rounded-md border border-border p-3">
                <div><p className="font-medium">This transaction</p>
                  <p className="break-words">{transaction.description}</p>
                  <p className="text-muted-foreground">{formatDate(transaction.date)} · {formatCurrency(transaction.amount, transaction.localCurrency)}</p></div>
                <div className="border-t border-border pt-2">
                  <p className="font-medium">Possible match</p>
                  {duplicateMatches.length ? <ol className="mt-2 space-y-3" aria-label="Possible matching transactions">
                    {(moreMatchesOpen ? duplicateMatches : duplicateMatches.slice(0, 1)).map((match, index) => <li key={match.id} className="space-y-1 border-t border-border pt-2 first:border-0 first:pt-0">
                      {duplicateMatches.length > 1 && <p className="text-xs font-medium text-muted-foreground">Match {index + 1} of {duplicateMatches.length}</p>}
                      <p className="break-words">{match.description}</p>
                      <p className="text-muted-foreground">{formatDate(match.date)} · {formatCurrency(match.amount, match.localCurrency)}</p>
                      <Button type="button" size="sm" variant="outline" onClick={() => {
                        navigatingToMatch.current = true;
                        setOpen(null);
                        onShowMatch(match.id);
                      }}>{index === 0 ? 'Show matching transaction' : `Show match ${index + 1}`}</Button>
                    </li>)}
                  </ol> : <p className="mt-2 text-muted-foreground">No matching saved transaction is currently available.</p>}
                  {duplicateMatches.length > 1 && <button type="button" className="mt-3 inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
                    aria-expanded={moreMatchesOpen} onClick={() => setMoreMatchesOpen(value => !value)}>
                    {moreMatchesOpen ? <><ChevronUp className="size-3" />Show fewer matches</>
                      : <><ChevronDown className="size-3" />{duplicateMatches.length - 1} more possible {duplicateMatches.length === 2 ? 'match' : 'matches'}</>}
                  </button>}
                </div>
              </div>
            </div>
          </FlagDetails>
        </Popover>
      )}
      {showOtherAnomaly && (
        <Popover open={open === 'anomaly'} onOpenChange={next => setPopover('anomaly', next)}>
          {anomalyTrigger(!otherAnomalyActive)}
          <FlagDetails label="Anomaly" dismissed={!otherAnomalyActive} error={error}
            onEdit={() => { setOpen(null); onEdit(); }}
            onAction={() => change('anomaly', otherAnomalyActive)}>
            <ul className="list-disc space-y-2 pl-4">
              {otherAnomalyTypes.length
                ? otherAnomalyTypes.map(type => {
                  const label = ANOMALY_LABELS[type];
                  return <li key={type}>{label.charAt(0).toUpperCase() + label.slice(1)}</li>;
                })
                : <li>No specific reason was saved with this flag.</li>}
              {transaction.anomalyDetails?.amountDeviation !== undefined && (
                <li>Amount deviation: {transaction.anomalyDetails.amountDeviation.toFixed(1)} standard deviations.</li>
              )}
              {transaction.anomalyDetails?.frequencyCount !== undefined && (
                <li>{transaction.anomalyDetails.frequencyCount} transactions within {frequencyLabel}.</li>
              )}
            </ul>
          </FlagDetails>
        </Popover>
      )}
      <ReviewFlag transaction={transaction} onEdit={onEdit} hiddenReasons={['fingerprint_collision']}
        onChange={(dismiss, expected) => {
          const message = change('review', dismiss, true, expected);
          if (message) throw new Error(message);
        }} />
    </div>
  );
}
