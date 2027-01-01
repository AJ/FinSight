import type { Transaction } from '@/models/Transaction';
import { AnomalyType } from '@/models/AnomalyType';
import { DEBIT_SUB_TYPES, CREDIT_SUB_TYPES, type TransactionSubType } from '@/models/TransactionSubType';
import { TransactionType } from '@/models/TransactionType';
import { SourceType } from '@/models/SourceType';
import type { VerificationReport } from '@/lib/verification/verificationEngine';
import { contradictsBothDateReadings, isDateInterpretationUncertain, type StatementDateOrderEvidence } from '@/lib/parsers/dateParser';
import type { StatementFormat } from '@/types';
import { isFormDateValid } from '@/lib/validation/transactionEditDates';
import { isValidCombo } from '@/lib/classification/subtypeCategories';
import { calendarDateKey } from '@/lib/dateFormatter';

// Spec §6. Single source of truth for review-reason severity. Severity is an
// attribute of the reason record (derived), not a persisted field. The commit
// gate, the producing engines, and the review UI all import from here.
// Not a configuration extension point.

export interface ReviewReasonDef {
  severity: 'hard' | 'advisory';
  label: string;
  hint: string;
  flagHint?: string;
  // Short verb-phrase shown on the row marker pill — what the user should DO. The
  // tooltip/dialog carry the full label + hint (what is wrong). Kept short and roughly
  // uniform in length so the pill renders consistently.
  action: string;
}

export const REVIEW_REASONS = {
  amount_unconfirmed: {
    severity: 'advisory', label: 'Check transaction amount', action: 'Check amount',
    hint: 'Compare the imported amount with the transaction amount on the statement. Check the billed amount for a foreign purchase.',
  },
  description_unconfirmed: {
    severity: 'advisory', label: 'Check transaction description', action: 'Check description',
    hint: 'Compare the imported description with the original entry on your statement.',
  },
  date_unchecked: {
    severity: 'advisory',
    label: 'Date could not be verified',
    hint: 'Compare the imported date with the statement. Edit it if needed, or dismiss the flag if it is correct.',
    action: 'Check date',
  },
  possible_direction_mismatch: {
    severity: 'advisory',
    label: 'Possible direction mismatch',
    hint: 'The source indicates the opposite of the imported debit or credit direction. Check the statement before editing.',
    action: 'Check direction',
  },
  date_mismatch: {
    severity: 'advisory',
    label: 'Imported date conflicts with the printed date',
    hint: 'Neither day-first nor month-first order gives this date. Check the original statement and correct the transaction if needed.',
    action: 'Check date',
  },
  date_interpretation_uncertain: {
    severity: 'advisory',
    label: 'Date interpretation uncertain',
    hint: 'Check the interpreted date against the statement. Dismissal acknowledges review without verifying the date.',
    action: 'Check date',
  },
  classification_unresolved: {
    severity: 'hard',
    label: 'Classification unresolved',
    hint: 'The transaction purpose could not be established — select its subtype and category',
    action: 'Classify',
  },
  missing_or_invalid_field: {
    severity: 'hard',
    label: 'Missing or invalid field',
    hint: 'A required field (description, amount, date, type, subtype, or category) is missing or malformed',
    action: 'Fix field',
  },
  self_transfer_unresolved: {
    severity: 'hard',
    label: 'Unresolved transfer',
    hint: 'Confirm this is between your own accounts, or correct the role',
    action: 'Set category',
  },
  invalid_subtype_category: {
    severity: 'hard',
    label: 'Category not valid for subtype',
    hint: 'Select a subtype and category permitted for this bank/card source and debit/credit direction',
    action: 'Set category',
  },
  fingerprint_collision: {
    severity: 'advisory',          // was 'hard' (A2) — provisional: no duplicate-decision control yet
    label: 'Possible duplicate',
    hint: 'Possible duplicate — keep both or remove one (does not block commit)',
    flagHint: 'Another row in this import has similar details. Check both entries before removing either one.',
    action: 'Duplicate?',
  },
  subtype_direction_mismatch: {
    severity: 'hard',
    label: 'Subtype-direction conflict',
    hint: 'This subtype is not valid for the transaction direction (debit/credit)',
    action: 'Set subtype',
  },
  low_confidence: {
    severity: 'advisory',
    label: 'Low confidence',
    hint: 'Verify against the source',
    action: 'Verify',
  },
  subtype_inferred: {
    severity: 'hard',              // was 'advisory' (A1) — the subtype drives role/routing
    label: 'Subtype not confirmed',
    hint: 'The subtype is a default, not extracted — pick the subtype and category',
    flagHint: 'This record marks the subtype as unconfirmed. Check the subtype and category before saving.',
    action: 'Set subtype',
  },
  source_line_missing: {
    severity: 'advisory',
    label: 'Source line not reported',
    hint: 'The extraction did not report which statement line this row came from',
    action: 'Verify',
  },
} as const satisfies Record<string, ReviewReasonDef>;

export type ReviewReason = keyof typeof REVIEW_REASONS;

export function reviewReasonHint(reason: ReviewReason): string {
  const definition: ReviewReasonDef = REVIEW_REASONS[reason];
  return definition.flagHint ?? definition.hint;
}

export interface ReviewFlagState {
  reviewReasons: ReviewReason[];
  dismissedReviewReasons: ReviewReason[];
}

export function knownReviewReasons(state: ReviewFlagState): ReviewReason[] {
  return [...new Set([...state.reviewReasons, ...state.dismissedReviewReasons])];
}

export function classificationReviewFindings(reasons: readonly ReviewReason[]) {
  return {
    hasInferred: reasons.includes('subtype_inferred'),
    hasSelfTransferUnresolved: reasons.includes('self_transfer_unresolved'),
    hasClassificationUnresolved: reasons.includes('classification_unresolved'),
  };
}

export function requiresClassificationReview(reasons: readonly ReviewReason[]): boolean {
  const { hasInferred, hasSelfTransferUnresolved, hasClassificationUnresolved } = classificationReviewFindings(reasons);
  return hasInferred || hasSelfTransferUnresolved || hasClassificationUnresolved;
}

/** The user's classification decision takes precedence over an automated retry. */
export function requiresManualClassification(reasons: readonly ReviewReason[]): boolean {
  return classificationReviewFindings(reasons).hasClassificationUnresolved;
}

export function shouldHideReviewClassification(reasons: readonly ReviewReason[]): boolean {
  return requiresClassificationReview(reasons) || reasons.includes('invalid_subtype_category') ||
    reasons.includes('subtype_direction_mismatch');
}

/** Older rows can contain retired flags or require an explicit classification decision. */
export function restoreReviewFlags(
  stored: Partial<ReviewFlagState>,
  classification?: 'inferred' | 'unresolved',
): ReviewFlagState {
  const active = (stored.reviewReasons ?? []).filter(reason => Object.hasOwn(REVIEW_REASONS, reason));
  if (classification === 'inferred') active.push('subtype_inferred');
  if (classification === 'unresolved') active.push('classification_unresolved');
  const dismissed = (stored.dismissedReviewReasons ?? [])
    .filter(reason => Object.hasOwn(REVIEW_REASONS, reason) && !active.includes(reason));
  return updateReviewFlags({ reviewReasons: active, dismissedReviewReasons: dismissed });
}

/** Apply current findings without reactivating an acknowledged finding. */
export function updateReviewFlags(
  state: ReviewFlagState,
  { add = [], clear = [], dismiss = state.dismissedReviewReasons }: {
    add?: readonly ReviewReason[];
    clear?: readonly ReviewReason[];
    dismiss?: readonly ReviewReason[];
  } = {},
): ReviewFlagState {
  const removed = new Set(clear);
  add.forEach(reason => removed.delete(reason));
  const known = new Set(knownReviewReasons(state).filter(reason => !removed.has(reason)));
  add.forEach(reason => known.add(reason));
  const dismissed = new Set(dismiss);
  return {
    reviewReasons: [...known].filter(reason => !dismissed.has(reason)),
    dismissedReviewReasons: [...known].filter(reason => dismissed.has(reason)),
  };
}

export function reviewFlagsAfterEdit(
  transaction: Transaction,
  edit: Pick<Transaction, 'date' | 'type' | 'transactionSubType' | 'dismissedReviewReasons'> & { category: string; amount?: number; description?: string },
  context: 'import' | 'saved',
) {
  const dateChanged = calendarDateKey(transaction.date) !== calendarDateKey(edit.date);
  const directionChanged = transaction.type !== edit.type;
  const classificationChanged = directionChanged || transaction.transactionSubType !== edit.transactionSubType ||
    transaction.category.id !== edit.category || requiresClassificationReview(transaction.reviewReasons);
  const clear = transaction.reviewReasons.filter(isBlocking);
  if (classificationChanged) clear.push(...transaction.dismissedReviewReasons.filter(isBlocking));
  if (edit.amount !== undefined && edit.amount !== transaction.amount) clear.push('amount_unconfirmed');
  if (edit.description !== undefined && edit.description !== transaction.description) clear.push('description_unconfirmed');
  if (dateChanged) clear.push('date_interpretation_uncertain', 'date_unchecked', 'date_mismatch');
  if (directionChanged) clear.push('possible_direction_mismatch');
  if (context === 'import') clear.push('low_confidence');
  return {
    flags: updateReviewFlags(transaction, { clear, dismiss: edit.dismissedReviewReasons }),
    dateChanged, directionChanged, classificationChanged,
  };
}

export function reviewFlagsAfterClassification(
  state: ReviewFlagState,
  finding: { unresolved: true } | {
    unresolved?: false; inferred: boolean; selfTransfer: boolean; invalidCombination: boolean; changed: boolean;
  },
): ReviewFlagState {
  if (finding.unresolved) return updateReviewFlags(state, { add: ['classification_unresolved'] });
  const clear: ReviewReason[] = finding.inferred ? [] : [
    'subtype_inferred', 'invalid_subtype_category', 'subtype_direction_mismatch', 'self_transfer_unresolved',
  ];
  const add: ReviewReason[] = [];
  if (finding.inferred) add.push('subtype_inferred');
  if (finding.selfTransfer) add.push('self_transfer_unresolved');
  if (finding.invalidCombination) add.push('invalid_subtype_category');
  // A changed classification supersedes an acknowledgment of its old classification.
  const dismiss = finding.changed
    ? state.dismissedReviewReasons.filter(reason => !clear.includes(reason) && !add.includes(reason))
    : state.dismissedReviewReasons;
  return updateReviewFlags(state, { add, clear, dismiss });
}

export const HARD_REASONS: ReadonlySet<ReviewReason> = new Set(
  (Object.entries(REVIEW_REASONS) as [ReviewReason, ReviewReasonDef][])
    .filter(([, d]) => d.severity === 'hard')
    .map(([k]) => k),
);

// Compatibility threshold for older reports without per-field evidence.
const VERIFICATION_FLAG_THRESHOLD = 85;
// Category-confidence FLAG threshold (spec §6.2). The categorizer's own confidence
// in its category assignment; below this the row is flagged low_confidence.
const CATEGORY_CONFIDENCE_FLAG_THRESHOLD = 0.85;

function hasMissingOrInvalidField(t: Transaction): boolean {
  // subtype is guaranteed present on LLM-extracted rows (fromExtracted/fromJSON),
  // but CSV/XLS imports build Transaction positionally and bypass that guarantee,
  // so an absent subtype is reachable and must be caught here (spec §6.1).
  if (!t.transactionSubType) return true;
  if (!t.category) return true;
  return validateEditableTransactionFields(t) !== null;
}

// A subtype valid only for the opposite direction (e.g. a debit "refund") is a
// data error (spec §3.1 / §4 table). DEBIT/CREDIT_SUB_TYPES enumerate which
// subtypes each direction permits; a subtype absent from its direction's list is
// flagged hard so it is corrected before commit. Absent subtypes are caught
// earlier by hasMissingOrInvalidField, so this only runs when one is set.
function hasDirectionMismatch(type: 'debit' | 'credit', subtype: TransactionSubType | undefined): boolean {
  if (!subtype) return false;
  const valid = type === 'debit' ? DEBIT_SUB_TYPES : CREDIT_SUB_TYPES;
  return !valid.includes(subtype);
}

/**
 * Assign review reasons to transactions (spec §6). Runs on every import,
 * including CSV/XLS, which produce no verification report — `report` is optional.
 *
 * Collect-all (spec §6.4): every reason that applies is added; hard and advisory
 * reasons coexist on the same row. This stamper runs AFTER the categorizer and
 * UNIONS its reasons onto whatever the categorizer already set (it does not
 * overwrite). Display priority (spec §6.3) is a presentation concern, handled by
 * sortedForDisplay — not by selection here.
 *
 * Hard (spec §6.1) — produced here:
 *  - missing/invalid required field  -> missing_or_invalid_field   [transaction]
 *  - subtype-direction conflict      -> subtype_direction_mismatch [transaction]
 *  - subtype inferred from direction -> subtype_inferred           [preserved producer reason]
 * Advisory (spec §6.2) — owned here:
 *  - missing amount/description evidence or low category confidence -> low_confidence
 *  - unresolved source date or conflicting direction -> a field-specific advisory
 *  - duplicate                       -> fingerprint_collision (provisional)  [report]
 *
 * Reconciliation failure is NOT stamped per-transaction: it is a statement-level
 * fact, so stamping every row made the per-row indicator meaningless. It is surfaced
 * once, via the VerificationSummary banner on the review page (report.reconciliation).
 *
 * low_confidence is a single reason (spec §6.2: the extraction-vs-category
 * distinction is not tracked); it fires when EITHER confidence is low.
 *
 * With no report (CSV/XLS), the report-based lookups no-op and only the
 * transaction-derived reasons can fire — which is exactly what CSV/XLS needs,
 * since every such row has an inferred subtype (subtype_inferred, hard) plus a
 * keyword-fallback category confidence (0.3 → low_confidence, advisory).
 *
 * subtype_inferred is hard (A1): an inferred subtype means the row's role/routing
 * is a guess, so it cannot be trusted through to commit. fingerprint_collision is
 * an advisory about repeated extraction within this import. Review presents it
 * while the source batch is available; the save boundary clears it.
 */
export function applyVerificationReviewReasons(
  transactions: Transaction[],
  report?: VerificationReport,
  source?: { format: StatementFormat; dateOrderEvidence?: StatementDateOrderEvidence },
): Transaction[] {
  const duplicateIds = new Set((report?.duplicates ?? []).map((t) => t.id));
  // Older reports can carry only the score or rejected membership.
  const rejectedIds = new Set(
    (report?.rejected ?? []).map((t) => (t && typeof t.id === 'string' ? t.id : null)).filter((id): id is string => id !== null),
  );
  const confidenceById = new Map<string, number>();
  const evidenceById = new Map([
    ...(report?.verified ?? []), ...(report?.rejected ?? []),
  ].filter(row => row?.verification && typeof row.id === 'string')
    .map(row => [row.id, row.verification] as const));
  // The report is a contract seam: today it comes from a deterministic engine, but
  // schema drift (LLM-derived reports, storage round-trips) could yield verified
  // entries missing id or carrying a non-number confidence. Validate each entry's
  // shape before keying the map — otherwise it keys on undefined ids and compares
  // string confidences (`'70' < 85` coerces to true), silently mis-flagging rows.
  for (const v of report?.verified ?? []) {
    if (v && typeof v.id === 'string' && typeof v.confidence === 'number') {
      confidenceById.set(v.id, v.confidence);
    }
  }

  return transactions.map((t) => {
    const add: ReviewReason[] = [];
    const clear: ReviewReason[] = [];

    if (hasMissingOrInvalidField(t)) {
      add.push('missing_or_invalid_field');
    }
    if (hasDirectionMismatch(t.type, t.transactionSubType)) {
      add.push('subtype_direction_mismatch');
    }

    const conf = confidenceById.get(t.id);
    const evidence = evidenceById.get(t.id);
    const lowVerification = evidence
      ? !evidence.amountMatched || !evidence.descriptionMatched
      : rejectedIds.has(t.id) || (conf !== undefined && conf < VERIFICATION_FLAG_THRESHOLD);
    const dateUncertain = evidence?.dateCheck === 'inconclusive' ||
      (!evidence && source?.dateOrderEvidence && isDateInterpretationUncertain(t.sourceDateText, source.dateOrderEvidence));
    // The PDF may still have copied dates when there is no summary to verify.
    if (evidence?.dateCheck === 'mismatch' ||
        (!evidence && source?.dateOrderEvidence && contradictsBothDateReadings(t.sourceDateText, t.date))) {
      add.push('date_mismatch');
      clear.push('date_interpretation_uncertain', 'date_unchecked');
    } else if (dateUncertain) {
      add.push('date_interpretation_uncertain');
      clear.push('date_unchecked', 'date_mismatch');
    } else if (evidence?.dateCheck === 'unconfirmed') {
      add.push('date_unchecked');
      clear.push('date_interpretation_uncertain', 'date_mismatch');
    }
    if (evidence?.amountUnconfirmed) add.push('amount_unconfirmed');
    if (evidence?.descriptionUnconfirmed) add.push('description_unconfirmed');
    if (evidence?.typeContradicted) {
      add.push('possible_direction_mismatch');
    }
    const lowCategory =
      typeof t.categoryConfidence === 'number' &&
      t.categoryConfidence < CATEGORY_CONFIDENCE_FLAG_THRESHOLD;
    if (lowVerification || lowCategory) {
      add.push('low_confidence');
    }
    if (duplicateIds.has(t.id)) {
      add.push('fingerprint_collision');
    }
    if (source?.format === 'pdf' && t.sourceLine === undefined) add.push('source_line_missing');

    const flags = updateReviewFlags(t, { add, clear });
    if (flags.reviewReasons.length === t.reviewReasons.length &&
        flags.reviewReasons.every((reason, index) => reason === t.reviewReasons[index]) &&
        flags.dismissedReviewReasons.length === t.dismissedReviewReasons.length &&
        flags.dismissedReviewReasons.every((reason, index) => reason === t.dismissedReviewReasons[index])) return t;
    return t.cloneWith(flags);
  });
}

export interface DialogFormState {
  type: "debit" | "credit";
  sourceType: SourceType | undefined;
  amount: number;                       // may be NaN
  date: Date | null;                    // null when invalid
  description: string;
  transactionSubType: TransactionSubType | undefined;
  categoryId: string;                   // "" when blank
  llmConfidence: number | undefined; // Extraction confidence retained in this form-state shape; hard checks do not use it.
  isForcedSelection: boolean;           // row carries a classification-decision reason
  hasInferred: boolean;                 // subtype_inferred on the original row
  hasSelfTransferUnresolved: boolean;   // self_transfer_unresolved on the original row
  hasClassificationUnresolved?: boolean;
}

/** Evaluate blocking reasons against the edited fields. Classification prompts
 * stay active until both selections are present and the combination can be validated. */
export function computeDialogHardReasons(form: DialogFormState): ReviewReason[] {
  const subtypeValid = !!form.transactionSubType;
  const categoryValid = !!form.categoryId;
  const bothPicked = subtypeValid && categoryValid;

  const hard: ReviewReason[] = [];

  // Data-deficiency reasons — re-derived from the edited fields.
  if (validateEditableTransactionFields(form)) hard.push("missing_or_invalid_field");
  if (subtypeValid) {
    const directionMismatch = hasDirectionMismatch(form.type, form.transactionSubType);
    if (directionMismatch) {
      hard.push("subtype_direction_mismatch");
    }
    if (
      categoryValid &&
      !directionMismatch &&
      validateTransactionClassification(form.sourceType, {
        transactionSubType: form.transactionSubType, category: form.categoryId,
        type: form.type === "credit" ? TransactionType.Credit : TransactionType.Debit,
      })
    ) {
      hard.push("invalid_subtype_category");
    }
  }
  // Classification-decision reasons — cleared once the user picks both.
  if (form.hasInferred && !bothPicked) hard.push("subtype_inferred");
  if (form.hasSelfTransferUnresolved && !bothPicked) hard.push("self_transfer_unresolved");
  if (form.hasClassificationUnresolved && !bothPicked) hard.push("classification_unresolved");
  // A normal (non-forced) row whose subtype/category the user cleared is a missing field.
  if (!form.isForcedSelection && (!subtypeValid || !categoryValid) && !hard.includes("missing_or_invalid_field")) {
    hard.push("missing_or_invalid_field");
  }

  return hard;
}

export function normalizeSourceDescription(text: string): string {
  return text
    .normalize('NFC').toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}_\s.,/|\-]/gu, "")
    .replace(/\s+/g, " ").trim()
}

export function transactionDuplicateFieldsKey(tx: Transaction): string {
  const normalizedDesc = normalizeSourceDescription(tx.description)
  const amountKey = tx.localCurrency.code + '|' + tx.amount
  return `${calendarDateKey(tx.date)}|${amountKey}|${tx.type}|${normalizedDesc}`
}

const duplicateReason = 'fingerprint_collision';

export function hasDuplicateReviewFlag(row: Transaction): boolean {
  return row.reviewReasons.includes(duplicateReason) || row.dismissedReviewReasons.includes(duplicateReason);
}

/** A missing peer disproves a duplicate. Review cannot establish a new source match. */
export function refreshReviewDuplicateFlags(rows: Transaction[], before: Transaction, after?: Transaction): Transaction[] {
  const beforeKey = transactionDuplicateFieldsKey(before);
  const afterKey = after && transactionDuplicateFieldsKey(after);
  if (beforeKey === afterKey) return rows;

  const counts = new Map<string, number>();
  const affected = rows.filter(row => {
    const key = transactionDuplicateFieldsKey(row);
    if (key !== beforeKey && key !== afterKey) return false;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return hasDuplicateReviewFlag(row);
  });
  const cleared = new Set(affected.filter(row => counts.get(transactionDuplicateFieldsKey(row)) === 1));
  if (cleared.size === 0) return rows;
  return rows.map(row => cleared.has(row) ? row.cloneWith(updateReviewFlags(row, { clear: [duplicateReason] })) : row);
}

type EditableSourceFields = Pick<Transaction, 'description' | 'amount'> & { date: Date | null };

/** Stage, editor and commit all use the same required-field checks. */
export function editableTransactionFieldErrors(edit: EditableSourceFields) {
  return {
    date: isFormDateValid(edit.date) ? null : 'Enter a valid transaction date between 1 January 2000 and today.',
    description: typeof edit.description === 'string' && edit.description.trim() ? null : 'Enter a transaction description.',
    amount: typeof edit.amount === 'number' && Number.isFinite(edit.amount) && edit.amount >= 0
      ? null : 'Enter a valid non-negative amount.',
  };
}

export function validateEditableTransactionFields(edit: EditableSourceFields): string | null {
  const { date, description, amount } = editableTransactionFieldErrors(edit);
  return date ?? description ?? amount;
}

export function validateRecordedTransactionSource(source: Transaction['sourceType']): string | null {
  return source === SourceType.Bank || source === SourceType.CreditCard
    ? null : 'This transaction has no recorded bank or card source. Its classification cannot be edited safely.';
}

export function validateTransactionClassification(
  source: Transaction['sourceType'],
  classification: Pick<Transaction, 'transactionSubType' | 'type'> & { category: string },
): string | null {
  const { transactionSubType, category, type } = classification;
  return transactionSubType && isValidCombo(transactionSubType, category, type, source)
    ? null : 'Select a type, subtype and category permitted for this bank or card transaction.';
}

export function validateReviewAcknowledgements(state: ReviewFlagState, dismissed: readonly ReviewReason[]): string | null {
  const available = new Set(knownReviewReasons(state));
  return dismissed.some(reason => !Object.hasOwn(REVIEW_REASONS, reason) || !available.has(reason) ||
    (HARD_REASONS.has(reason) && !state.dismissedReviewReasons.includes(reason)))
    ? 'Review acknowledgements must be handled through the transaction flag.' : null;
}

export function reviewFlagDismissalError(transaction: Transaction, context: 'saved' | 'import' = 'saved'): string | null {
  if (context === 'import' && hasHardReason(transaction.reviewReasons)) {
    return 'Correct the required fields before dismissing this flag.';
  }
  const invalid = validateRecordedTransactionSource(transaction.sourceType)
    ?? validateEditableTransactionFields(transaction)
    ?? validateTransactionClassification(transaction.sourceType, {
      transactionSubType: transaction.transactionSubType, type: transaction.type, category: transaction.category.id,
    })
    ?? validateReviewAcknowledgements(transaction, transaction.dismissedReviewReasons);
  return invalid ? `Correct this transaction before dismissing its review flag. ${invalid}` : null;
}

export function buildReviewFlagChange(transaction: Transaction, dismiss: boolean, context: 'saved' | 'import' = 'saved',
  excludedReasons: readonly ReviewReason[] = []): Transaction {
  if (dismiss) {
    const invalid = reviewFlagDismissalError(transaction, context);
    if (invalid) throw new Error(invalid);
  }
  const reasons = knownReviewReasons(transaction).filter(reason => !excludedReasons.includes(reason));
  if (reasons.length === 0) {
    throw new Error('This review reminder is no longer present. Reopen the flag to see its current details.');
  }
  if (dismiss ? !reasons.some(reason => transaction.reviewReasons.includes(reason))
    : !reasons.some(reason => transaction.dismissedReviewReasons.includes(reason))) return transaction;
  const dismissedReasons = new Set(transaction.dismissedReviewReasons);
  for (const reason of reasons) {
    if (dismiss) dismissedReasons.add(reason);
    else dismissedReasons.delete(reason);
  }
  return transaction.cloneWith({
    ...updateReviewFlags(transaction, { dismiss: [...dismissedReasons] }),
    ...(dismiss && transaction.legacyClassification ? { legacyClassification: { ...transaction.legacyClassification, unresolved: false } } : {}),
  });
}

/** A saved duplicate finding has an identified ledger counterpart. */
export function hasDuplicateConcern(transaction: Transaction): boolean {
  return Boolean(transaction.isAnomaly && transaction.anomalyTypes?.includes(AnomalyType.Duplicate));
}

/** Import extraction evidence ends when Review is saved; it is not a ledger finding. */
export function clearImportDuplicateFinding(transaction: Transaction): Transaction {
  if (!knownReviewReasons(transaction).includes('fingerprint_collision')) return transaction;
  return transaction.cloneWith(updateReviewFlags(transaction, { clear: ['fingerprint_collision'] }));
}

export function activeAnomalyTypes(transaction: Transaction): AnomalyType[] {
  if (!transaction.isAnomaly || transaction.anomalyDismissed) return [];
  return (transaction.anomalyTypes ?? []).filter(type => !transaction.dismissedAnomalyTypes.includes(type));
}

export function hasActiveAnomaly(transaction: Transaction): boolean {
  return Boolean(transaction.isAnomaly && !transaction.anomalyDismissed &&
    (!transaction.anomalyTypes?.length || activeAnomalyTypes(transaction).length));
}

export function duplicateConcernIsActive(transaction: Transaction): boolean {
  return activeAnomalyTypes(transaction).includes(AnomalyType.Duplicate);
}

/** Acknowledge only the saved duplicate; unrelated anomalies stay active. */
export function buildDuplicateConcernChange(transaction: Transaction, dismiss: boolean): Transaction {
  if (!hasDuplicateConcern(transaction)) throw new Error('This duplicate concern is no longer present. Reopen the flag.');
  const anomalyTypes = transaction.anomalyTypes ?? [];
  const dismissedAnomalyTypes = new Set(transaction.anomalyDismissed ? anomalyTypes : transaction.dismissedAnomalyTypes);
  if (anomalyTypes.includes(AnomalyType.Duplicate)) {
    if (dismiss) dismissedAnomalyTypes.add(AnomalyType.Duplicate);
    else dismissedAnomalyTypes.delete(AnomalyType.Duplicate);
  }
  return transaction.cloneWith({
    dismissedAnomalyTypes: [...dismissedAnomalyTypes],
    anomalyDismissed: transaction.anomalyDismissed && dismiss,
  });
}

/** Whether a review reason blocks commit. Advisory reasons and null do not. */
export function isBlocking(reason: ReviewReason | null | undefined): boolean {
  return !!reason && HARD_REASONS.has(reason);
}

// --- List model (spec §6.4) ------------------------------------------------
// A transaction carries ALL its reasons at once (`reviewReasons: ReviewReason[]`),
// so a row can be, say, both subtype_inferred (hard) and low_confidence (advisory).
// These helpers treat the array as a set: deduped on add, order-independent on
// read. Order only matters for display, handled by DISPLAY_ORDER below.

/** Does the list contain ANY hard reason? (Save is blocked while it does.) */
export function hasHardReason(reasons: readonly ReviewReason[]): boolean {
  return reasons.some((r) => HARD_REASONS.has(r));
}

/** Does the row need attention? True when the row has any review reasons.
 * After commit, only some advisory reasons can remain — hard reasons are blocked
 * at the gate, and low_confidence is cleared when saving. */
export function needsAttention(reasons: ReviewReason[]): boolean {
  return reasons.length > 0;
}

// Presentation order when several reasons coexist (spec §6.3). Display only —
// nothing is hidden, and stampers do not consult this (they collect all).
export const DISPLAY_ORDER: readonly ReviewReason[] = [
  'missing_or_invalid_field',
  'subtype_direction_mismatch',
  'classification_unresolved',
  'subtype_inferred',
  'invalid_subtype_category',
  'self_transfer_unresolved',
  'low_confidence',
  'date_mismatch',
  'date_interpretation_uncertain',
  'amount_unconfirmed',
  'description_unconfirmed',
  'date_unchecked',
  'possible_direction_mismatch',
  'source_line_missing',
  'fingerprint_collision',
];

const DISPLAY_RANK: ReadonlyMap<ReviewReason, number> = new Map(
  DISPLAY_ORDER.map((r, i) => [r, i]),
);

/** Return the reasons sorted by DISPLAY_ORDER (unknown reasons sort last). */
export function sortedForDisplay(reasons: ReviewReason[]): ReviewReason[] {
  return [...reasons].sort((a, b) => (DISPLAY_RANK.get(a) ?? Infinity) - (DISPLAY_RANK.get(b) ?? Infinity));
}

export interface ReviewReasonCount { readonly reason: ReviewReason; readonly count: number }

/** Count each active reason once per transaction; dismissed reasons do not contribute. */
export function countReviewReasons(rows: readonly { readonly reviewReasons: readonly ReviewReason[] }[]): ReviewReasonCount[] {
  const counts = new Map<ReviewReason, number>();
  for (const row of rows) {
    for (const reason of new Set(row.reviewReasons)) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  return [...counts].map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || (DISPLAY_RANK.get(a.reason) ?? Infinity) - (DISPLAY_RANK.get(b.reason) ?? Infinity));
}

/** The single reason to surface as the row marker (highest display priority), or null
 *  when the row is clean. The marker pill shows this reason's `action` text. */
export function topReason(reasons: ReviewReason[]): ReviewReason | null {
  const sorted = sortedForDisplay(reasons);
  return sorted.length > 0 ? sorted[0] : null;
}
