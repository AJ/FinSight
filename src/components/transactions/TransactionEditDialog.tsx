"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Info } from "lucide-react";
import { useSettingsStore } from "@/lib/store/settingsStore";
import { parseMonetaryCell } from '@/lib/parsers/monetaryCell';
import { validateInternationalTransactionEdit, validateSavedEdit, type InternationalTransactionEdit, type SavedTransactionEdit } from '@/lib/services/transactionEdit';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Transaction, TransactionType, CategorizedBy, type Currency } from "@/types";
import { cn } from "@/lib/utils";
import { type TransactionSubType, formatSubType, DEBIT_SUB_TYPES, CREDIT_SUB_TYPES } from "@/models/Transaction";
import { format } from "date-fns";
import "@/lib/categorization/categories";
import { categoriesFor } from "@/lib/classification/subtypeCategories";
import { accountingTreatment } from "@/lib/classification/accountingTreatment";
import { classificationGuidance, needsSavedClassification } from '@/lib/review/savedClassification';
import { classificationReviewFindings, computeDialogHardReasons, editableTransactionFieldErrors, HARD_REASONS, REVIEW_REASONS, requiresClassificationReview, reviewFlagsAfterEdit, sortedForDisplay } from "@/lib/review/reviewReasons";
import {
  parseFormDate,
  dateInputBounds,
} from "../review/reviewEditDialogCompanion";

// Import Review presents classification guesses blank (spec §6.3 mechanism 2).
// Saved-row editing shows the stored values. Reviewing an unchanged transaction
// belongs to the flag popover; Save requires an actual field change.

const selectClass =
  "flex h-9 w-full rounded-md border border-input bg-background text-foreground px-3 py-1 text-sm shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 [color-scheme:dark] [&>option]:bg-background [&>option]:text-foreground";

// Selects don't pick up aria-invalid automatically (unlike Input), so an invalid
// select gets the destructive border/ring added by hand to match the Input style.
const invalidSelectClass =
  "border-destructive ring-2 ring-destructive/30 focus-visible:ring-destructive/40";

const fieldGrid = "grid grid-cols-[minmax(0,1.5fr)_repeat(3,minmax(0,1fr))] gap-4";
const fieldRow = `${fieldGrid} items-center`;
// All confidence fields on Transaction are 0-1. Show as a rounded percent.
function confidencePct(v: number | undefined): string | null {
  return typeof v === "number" && isFinite(v) ? `${Math.round(v * 100)}%` : null;
}

interface CommonEditDialogProps {
  transaction: Transaction | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}
type TransactionEditDialogProps = CommonEditDialogProps & (
  { mode?: 'review'; onSave: (id: string, updates: Record<string, unknown>) => void } |
  { mode: 'saved'; onSavedSave: (edit: SavedTransactionEdit) => void }
);

export function TransactionEditDialog(props: TransactionEditDialogProps) {
  const { transaction, open, onOpenChange } = props;
  // Local working state — only flushed to parent on Save.
  // Parent resets this via key={editingId}, so no manual reset needed.
  const [edits, setEdits] = useState<Record<string, unknown>>({});
  const [showAllReasons, setShowAllReasons] = useState(false);
  const [amountText, setAmountText] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [internationalDraft, setInternationalDraft] = useState<{
    checked: boolean; currency?: Currency; amount: string;
  } | null>(null);
  const getAvailableCurrencies = useSettingsStore(state => state.getAvailableCurrencies);

  if (!transaction) return null;

  // Read from local edits first, fall back to original transaction
  const get = <T,>(field: string, fallback: T): T =>
    (field in edits ? edits[field] : fallback) as T;

  const currentType = get("type", transaction.type);
  const subtypes = (currentType === "debit" ? DEBIT_SUB_TYPES : CREDIT_SUB_TYPES)
    .filter(subtype => categoriesFor(subtype, currentType, transaction.sourceType).length > 0);

  const classificationNeedsReview = requiresClassificationReview(transaction.reviewReasons);
  const forceClassify = props.mode !== 'saved' && classificationNeedsReview;

  // A saved subtype can be valid on its own but conflict with the category.
  // Show it for correction without reinstating it in accounting. Never guess
  // a replacement for an unknown label or preselect an already valid pair.
  const evidence = transaction.legacyClassification;
  const conflictingSubtype = props.mode === 'saved' && evidence?.unresolved && !transaction.transactionSubType
    ? subtypes.find(subtype => subtype === evidence.subtype &&
      !categoriesFor(subtype, currentType, transaction.sourceType).some(category => category.id === transaction.category.id))
    : undefined;
  const currentSubType = get(
    "transactionSubType",
    forceClassify ? undefined : transaction.transactionSubType ?? conflictingSubtype,
  );
  const allowedCategories = currentSubType ? categoriesFor(currentSubType, currentType, transaction.sourceType) : [];
  const currentCategoryRaw = get("category", forceClassify ? "" : transaction.category.id);
  const currentCategory = props.mode === 'saved' || allowedCategories.some((c) => c.id === currentCategoryRaw)
    ? currentCategoryRaw
    : "";
  const treatment = accountingTreatment(transaction, {
    type: currentType,
    subType: currentSubType,
    categoryId: currentCategoryRaw,
  });

  const liveAmount = get<number>("amount", transaction.amount);
  const liveDate = get<Date>("date", transaction.date);
  const liveDescription = get<string>('description', transaction.description);
  const sourceFields = { amount: liveAmount, date: liveDate, description: liveDescription };
  // Validate-before-save: recompute hard reasons against the live form state. Save
  // stays disabled while any hard reason remains.
  const hardReasons = computeDialogHardReasons({
    type: currentType === TransactionType.Credit ? "credit" : "debit",
    sourceType: transaction.sourceType,
    ...sourceFields,
    transactionSubType: currentSubType,
    categoryId: currentCategory,
    llmConfidence: transaction.llmConfidence, // Pass through extraction confidence; editing does not recalculate it.
    isForcedSelection: forceClassify,
    ...classificationReviewFindings(transaction.reviewReasons),
  });

  const dateBounds = dateInputBounds();
  const initialOriginalAmount = transaction.originalAmount == null ||
    (transaction.originalAmount === 0 && !transaction.originalCurrency)
    ? '' : String(transaction.originalAmount);
  const international = internationalDraft ?? {
    checked: transaction.isInternational,
    currency: transaction.originalCurrency,
    amount: initialOriginalAmount,
  };
  const currencies = getAvailableCurrencies();
  const billedAmount = amountText === null ? null : parseMonetaryCell(amountText);
  const billedMismatch = billedAmount?.kind === 'value' && billedAmount.currency
    && !billedAmount.currency.codes.includes(transaction.localCurrency.code.toUpperCase());
  const originalAmount = international.amount.trim() ? parseMonetaryCell(international.amount) : null;
  const internationalEdit: InternationalTransactionEdit | undefined = internationalDraft ? {
    isInternational: international.checked,
    originalCurrency: international.checked ? international.currency : undefined,
    originalAmount: international.checked && originalAmount
      ? originalAmount.kind === 'value' ? originalAmount.value : NaN
      : undefined,
  } : undefined;
  const internationalChanged = internationalEdit !== undefined && (
    internationalEdit.isInternational !== transaction.isInternational ||
    internationalEdit.originalCurrency?.code !== transaction.originalCurrency?.code ||
    internationalEdit.originalAmount !== (transaction.originalAmount ?? undefined)
  );
  // Even a paste with the same number can contradict the selected currency.
  const originalMismatch = international.checked && international.currency && originalAmount?.kind === 'value'
    && originalAmount.currency && !originalAmount.currency.codes.includes(international.currency.code.toUpperCase());
  const internationalError = originalMismatch
    ? `Enter the original amount in ${international.currency?.code} or change the original currency.`
    : internationalEdit && internationalChanged ? validateInternationalTransactionEdit(internationalEdit) : null;
  const fieldErrors = editableTransactionFieldErrors(sourceFields);
  const amountError = billedMismatch
    ? `Enter the billed amount in ${transaction.localCurrency.code}.` : fieldErrors.amount;
  const descriptionError = fieldErrors.description;
  const subtypeFieldValid = !!currentSubType && subtypes.includes(currentSubType);
  const categoryFieldValid = !!currentCategory && allowedCategories.some(category => category.id === currentCategory);

  // The dialog is "dirty" only when the saved result would actually differ from the
  // stored transaction — a field reverted to its original value is not a change, so
  // the user cannot save-and-close without making a real change. Forced-classification
  // import rows present subtype and category blank, so picking both is a change.
  // A saved row displays its current values and requires a field change to Save.
  const fieldNetDiff =
    get<Date>("date", transaction.date).getTime() !== transaction.date.getTime() ||
    get<string>("description", transaction.description) !== transaction.description ||
    get<number>("amount", transaction.amount) !== transaction.amount ||
    currentType !== transaction.type ||
    (!forceClassify &&
      (currentSubType ?? undefined) !== (transaction.transactionSubType ?? undefined)) ||
    (!forceClassify && currentCategory !== transaction.category.id);
  const isDirty = fieldNetDiff || internationalChanged || (forceClassify && subtypeFieldValid && categoryFieldValid);
  const savedEdit: SavedTransactionEdit = { ...sourceFields,
    type: currentType, transactionSubType: currentSubType, category: currentCategory,
    dismissedReviewReasons: [...transaction.dismissedReviewReasons] };
  const savedValidation = props.mode === 'saved'
    ? validateSavedEdit(transaction, savedEdit)
    : null;
  const canSave = isDirty && !amountError && hardReasons.length === 0 && !savedValidation && !internationalError;
  // Banner = carried reasons, live-filtered (decision 2). Hard reasons present on the row
  // at open stay on the banner only while still unresolved against the live form; advisories
  // ride through. The set only ever shrinks during editing — it can never grow — so the
  // banner doesn't thrash. missing_or_invalid_field is dropped here: a per-field border
  // already signals it, and re-listing it is what caused the mid-edit flashing.
  const liveHard = new Set(hardReasons);
  const carriedHard = transaction.reviewReasons.filter(
    (r) => HARD_REASONS.has(r) && r !== "missing_or_invalid_field",
  );
  const advisoryReasons = transaction.reviewReasons.filter((r) => !HARD_REASONS.has(r));
  const bannerHard = carriedHard.filter((r) => liveHard.has(r));
  const bannerHasHard = bannerHard.length > 0;
  const allReasons = sortedForDisplay([...bannerHard, ...advisoryReasons]);
  const visibleReasons = showAllReasons ? allReasons : allReasons.slice(0, 2);
  const hiddenReasonCount = allReasons.length - visibleReasons.length;

  // Confidence readout: verification (extraction match) + category (categorization).
  // Read-only display of the stored values; not affected by in-flight edits.
  const confidenceParts: string[] = [];
  const categoryPct = confidencePct(transaction.categoryConfidence);
  if (categoryPct) confidenceParts.push(`Category ${categoryPct}`);
  const confidenceLine = confidenceParts.length > 0 ? confidenceParts.join(" · ") : null;

  const set = (updates: Record<string, unknown>) => {
    setSaveError(null);
    setEdits((prev) => ({ ...prev, ...updates }));
  };

  const handleSave = () => {
    if (!canSave) return;
    if (props.mode === 'saved') {
      try {
        props.onSavedSave({ ...savedEdit, international: internationalChanged ? internationalEdit : undefined });
        onOpenChange(false);
      } catch (error) {
        setSaveError(error instanceof Error ? error.message : 'The transaction could not be saved. Your draft is still here.');
      }
      return;
    }

    const finalEdits: Record<string, unknown> = { ...edits };
    if (internationalChanged && internationalEdit) {
      Object.assign(finalEdits, internationalEdit, { verificationConfidence: undefined });
    }

    const { flags, dateChanged, directionChanged } = reviewFlagsAfterEdit(transaction, savedEdit, 'import');
    Object.assign(finalEdits, flags);
    if (dateChanged || directionChanged) {
      finalEdits.verificationConfidence = undefined;
    }
    finalEdits.classificationIssue = undefined;

    // A category edit re-owns the categorization (categorizedBy=Manual is set in the
    // onChange). Drop the stale categorizer confidence so it cannot contradict a
    // user-confirmed category (and re-fire low_confidence on any future re-stamp).
    if ("category" in edits) {
      finalEdits.categoryConfidence = undefined;
    }

    // Extraction confidence is independent of the user's classification decision.

    props.onSave(transaction.id, finalEdits);
    setEdits({});
    onOpenChange(false);
  };

  const handleCancel = () => {
    setEdits({});
    setInternationalDraft(null);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={(isOpen) => { if (!isOpen) handleCancel(); }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-[620px]">
        <DialogHeader>
          <DialogTitle>Edit Transaction</DialogTitle>
          <DialogDescription className="sr-only">Edit transaction fields</DialogDescription>
        </DialogHeader>

        {props.mode === 'saved' && (
          <p className="text-sm text-muted-foreground">
            {transaction.sourceType === 'credit_card' ? 'Credit card' : transaction.sourceType === 'bank' ? 'Bank account' : 'Source not recorded'}
            {transaction.cardIssuer ? ` · ${transaction.cardIssuer}` : ''}{transaction.cardLastFour ? ` ****${transaction.cardLastFour}` : ''}
            {` · Amount in ${transaction.localCurrency.code}`}
          </p>
        )}
        {props.mode === 'saved' && classificationNeedsReview && (
          <p className="text-sm text-muted-foreground">
            {needsSavedClassification(transaction)
              ? classificationGuidance(transaction)
              : 'The saved classification needs review. Correct it here if needed, or dismiss its Review flag from the transaction list if it is already correct.'}
          </p>
        )}
        {props.mode !== 'saved' && confidenceLine && (
          <p className="text-xs text-muted-foreground">{confidenceLine}</p>
        )}

        {props.mode !== 'saved' && allReasons.length > 0 && (
          <div className="min-h-[3.5rem]">
            <div
              className={cn(
                "rounded-md border px-3 py-2 text-sm",
                bannerHasHard
                  ? "border-destructive/40 bg-destructive/10 text-destructive"
                  : "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
              )}
            >
              <p className="font-medium mb-1">
                {bannerHasHard ? "Resolve before saving" : "Review notes"}
              </p>
              {transaction.classificationIssue && (
                <p className="mb-2 break-words">
                  {transaction.classificationIssue.kind === 'category-conflict' ? 'Category conflict: '
                    : transaction.classificationIssue.kind === 'unresolved' ? 'Model explanation: ' : 'Classification issue: '}
                  {transaction.classificationIssue.message}
                </p>
              )}
              <ul className="space-y-1">
                {visibleReasons.map((r) => (
                  <li key={r} className="flex gap-2">
                    <span className={HARD_REASONS.has(r) ? "text-destructive" : "text-amber-600 dark:text-amber-400"}>●</span>
                    <span>
                      <span className="font-medium">{REVIEW_REASONS[r].label}</span>
                      <span className="opacity-70"> — {REVIEW_REASONS[r].hint}</span>
                    </span>
                  </li>
                ))}
              </ul>
              {/* The toggle stays mounted whenever there are more than two reasons —
                  collapsed shows "+N more", expanded shows "Show less". Gating on
                  hiddenReasonCount would unmount the button once expanded (it hits 0),
                  killing the collapse path. */}
              {allReasons.length > 2 && (
                <button
                  type="button"
                  onClick={() => setShowAllReasons((v) => !v)}
                  className="mt-1 text-xs underline opacity-70 hover:opacity-100"
                >
                  {showAllReasons ? "Show less" : `+${hiddenReasonCount} more`}
                </button>
              )}
            </div>
          </div>
        )}

        <div className="grid gap-4 py-4">
          {/* Date */}
          <div className={fieldRow}>
            <label htmlFor="edit-date" className="text-right text-sm font-medium">Date</label>
            <Input
              id="edit-date"
              type="date"
              min={dateBounds.min}
              max={dateBounds.max}
              aria-invalid={fieldErrors.date !== null}
              value={props.mode === 'saved' && !Number.isFinite(liveDate.getTime()) ? '' : format(get("date", transaction.date), "yyyy-MM-dd")}
              onChange={(e) => {
                const parsed = parseFormDate(e.target.value);
                if (parsed) set({ date: parsed });
                else if (props.mode === 'saved') set({ date: new Date(NaN) });
              }}
              className="col-span-3"
            />
          </div>

          {/* Description */}
          <div className={fieldRow}>
            <label htmlFor="edit-desc" className="text-right text-sm font-medium">Description</label>
            <div className="col-span-3 space-y-1">
              <Input
                id="edit-desc"
                aria-invalid={descriptionError !== null}
                aria-describedby={descriptionError ? 'edit-description-error' : undefined}
                value={liveDescription}
                onChange={(e) => set({ description: e.target.value })}
              />
              {descriptionError && <p id="edit-description-error" role="alert" className="text-sm text-destructive">{descriptionError}</p>}
            </div>
          </div>

          {/* Amount */}
          <div className={fieldRow}>
            <label htmlFor="edit-amount" className="text-right text-sm font-medium">Billed amount</label>
            <Input
              id="edit-amount"
              type="text"
              inputMode="decimal"
              aria-invalid={amountError !== null}
              aria-describedby={amountError ? 'edit-amount-error' : undefined}
              value={amountText ?? String(transaction.amount)}
              onChange={event => {
                // Preserve incomplete or invalid input until the user corrects it.
                setAmountText(event.target.value);
                const result = parseMonetaryCell(event.target.value);
                set({ amount: result.kind === 'value' ? result.value : NaN });
              }}
              className="col-span-3"
            />
            {amountError && <p id="edit-amount-error" role="alert"
              className="col-span-3 col-start-2 text-sm text-destructive">{amountError}</p>}
          </div>

          {/* Type */}
          <div className={fieldRow}>
            <label htmlFor="edit-type" className="text-right text-sm font-medium">Type</label>
            <select
              id="edit-type"
              aria-describedby="edit-accounting-treatment"
              value={currentType}
              onChange={(e) => set({
                type: e.target.value === "credit" ? TransactionType.Credit : TransactionType.Debit,
                // A type change re-scopes both subtype (direction-bound) and category
                // (subtype-bound). Reset both so the user re-picks under the new type —
                // otherwise a stale subtype silently becomes direction-invalid.
                transactionSubType: undefined,
                category: "",
              })}
              className={`col-span-3 ${selectClass}`}
            >
              <option value="credit">Credit</option>
              <option value="debit">Debit</option>
            </select>
          </div>

          {/* Subtype */}
          <div className={fieldRow}>
            <label htmlFor="edit-subtype" className="text-right text-sm font-medium">Subtype</label>
            <select
              id="edit-subtype"
              aria-describedby="edit-accounting-treatment"
              aria-invalid={!subtypeFieldValid}
              value={currentSubType ?? ""}
              onChange={(e) => {
                const newSub = (e.target.value || undefined) as TransactionSubType | undefined;
                // A subtype change is a re-classification: the category is scoped to the
                // subtype (§3.2 M:N), so ALWAYS reset it and force a re-pick — not only when
                // the old category happens to be invalid under the new subtype.
                set({ transactionSubType: newSub, category: "" });
              }}
              className={`col-span-3 ${selectClass} ${!subtypeFieldValid ? invalidSelectClass : ""}`}
            >
              <option value="">— select —</option>
              {props.mode === 'saved' && currentSubType && !subtypeFieldValid && (
                <option value={currentSubType} disabled>{formatSubType(currentSubType)} (not valid for this type)</option>
              )}
              {subtypes.map((st) => (
                <option key={st} value={st}>
                  {formatSubType(st)}
                </option>
              ))}
            </select>
          </div>

          {/* Category */}
          <div className={fieldRow}>
            <label htmlFor="edit-category" className="text-right text-sm font-medium">Category</label>
            <select
              id="edit-category"
              aria-describedby="edit-accounting-treatment"
              aria-invalid={!categoryFieldValid}
              value={currentCategory}
              onChange={(e) => set({
                category: e.target.value,
                categorizedBy: CategorizedBy.Manual,
              })}
              className={`col-span-3 ${selectClass} ${!categoryFieldValid ? invalidSelectClass : ""}`}
            >
              <option value="">— select —</option>
              {props.mode === 'saved' && currentCategory && !categoryFieldValid && (
                <option value={currentCategory} disabled>{transaction.category.name} (not valid for this subtype)</option>
              )}
              {allowedCategories.map((cat) => (
                <option key={cat.id} value={cat.id}>{cat.name}</option>
              ))}
            </select>
          </div>
          <div className={fieldGrid}>
            <div id="edit-accounting-treatment" aria-live="polite" aria-atomic="true" className="col-span-4 min-w-0 break-words text-sm leading-relaxed sm:col-span-3 sm:col-start-2">
              <p className="mb-1 font-medium">How this affects totals</p>
              <p className="text-muted-foreground">{treatment}</p>
            </div>
          </div>
          <div className={fieldRow}>
            <div className="flex items-center justify-end gap-1">
              <label htmlFor="edit-international" className="text-right text-sm font-medium">International transaction</label>
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button type="button" aria-label="About international transactions"
                      className="inline-flex shrink-0 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                      <Info className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>
                    Enter the original currency and amount shown on your statement.
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </div>
            <div className="col-span-3 flex items-center">
              <Checkbox id="edit-international" checked={international.checked} onCheckedChange={checked => {
                setSaveError(null);
                setInternationalDraft({ checked: checked === true, amount: '' });
              }} />
            </div>
            {international.checked && (
              <>
                <label htmlFor="edit-original-currency" className="text-right text-sm font-medium">Original currency</label>
                <select
                  id="edit-original-currency"
                  aria-describedby={internationalError ? 'edit-original-error' : undefined}
                  className={`col-span-3 ${selectClass}`}
                  value={international.currency?.code ?? ''}
                  onChange={event => setInternationalDraft({
                    ...international,
                    currency: currencies.find(currency => currency.code === event.target.value),
                  })}
                >
                  <option value="">Select currency</option>
                  {international.currency && !currencies.some(currency => currency.code === international.currency?.code) && (
                    <option value={international.currency.code}>{international.currency.code} · {international.currency.name}</option>
                  )}
                  {currencies.map(currency => (
                    <option key={currency.code} value={currency.code}>{currency.code} · {currency.name}</option>
                  ))}
                </select>
                <label htmlFor="edit-original-amount" className="text-right text-sm font-medium">Original amount</label>
                <Input id="edit-original-amount" className="col-span-3" type="text" aria-invalid={!!internationalError}
                  aria-describedby={internationalError ? 'edit-original-error' : undefined}
                  inputMode="decimal" value={international.amount}
                  onChange={event => setInternationalDraft({ ...international, amount: event.target.value })} />
                {internationalError && <p id="edit-original-error" role="alert"
                  className="col-span-3 col-start-2 text-sm text-destructive">{internationalError}</p>}
              </>
            )}
          </div>
        </div>

        {props.mode === 'saved' && (saveError || savedValidation && savedValidation !== descriptionError) && (
          <p role="alert" className="text-sm text-destructive">{saveError ?? savedValidation}</p>
        )}
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={handleCancel}>
            Cancel
          </Button>
          <Button onClick={handleSave} disabled={!canSave}>
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
