import { Transaction, type TransactionSubType } from '@/models/Transaction';
import { CategorizedBy, type TransactionType, type Currency } from '@/types';
import { reviewFlagsAfterEdit, validateEditableTransactionFields, validateRecordedTransactionSource,
  validateTransactionClassification, validateReviewAcknowledgements, type ReviewReason } from '@/lib/review/reviewReasons';
import { getCurrencyByCode } from '@/lib/parsers/currencyDetector';

export interface InternationalTransactionEdit {
  isInternational: boolean;
  originalCurrency?: Currency;
  originalAmount?: number;
}

export function validateInternationalTransactionEdit(edit: InternationalTransactionEdit): string | null {
  if (!edit.isInternational) return null;
  if (!edit.originalCurrency || !getCurrencyByCode(edit.originalCurrency.code)) return 'Select the original currency.';
  if (edit.originalAmount === undefined || !Number.isFinite(edit.originalAmount) || edit.originalAmount < 0) {
    return 'Enter a valid non-negative original amount.';
  }
  return null;
}

/** Only user-editable fields. Billed currency, source and import identity are fixed. */
export interface SavedTransactionEdit {
  date: Date;
  description: string;
  amount: number;
  type: TransactionType;
  transactionSubType: TransactionSubType | undefined;
  category: string;
  dismissedReviewReasons: ReviewReason[];
  international?: InternationalTransactionEdit;
}

export function savedEditOf(transaction: Transaction): SavedTransactionEdit {
  return { date: transaction.date, description: transaction.description, amount: transaction.amount,
    type: transaction.type, transactionSubType: transaction.transactionSubType, category: transaction.category.id,
    dismissedReviewReasons: [...transaction.dismissedReviewReasons] };
}

export function validateSavedEdit(transaction: Transaction, edit: SavedTransactionEdit): string | null {
  const fieldError = validateRecordedTransactionSource(transaction.sourceType)
    ?? validateEditableTransactionFields(edit);
  if (fieldError) return fieldError;
  if (edit.international) {
    const internationalError = validateInternationalTransactionEdit(edit.international);
    if (internationalError) return internationalError;
  }
  return validateTransactionClassification(transaction.sourceType, edit)
    ?? validateReviewAcknowledgements(transaction, edit.dismissedReviewReasons);
}

/** Build a complete valid replacement without changing the original or any store. */
export function buildSavedTransactionEdit(transaction: Transaction, edit: SavedTransactionEdit) {
  const error = validateSavedEdit(transaction, edit);
  if (error) throw new Error(error);
  const international = edit.international;
  const originalCurrency = international?.isInternational && international.originalCurrency
    ? getCurrencyByCode(international.originalCurrency.code) : undefined;
  const originalAmount = international?.isInternational ? international.originalAmount : undefined;
  const internationalChanged = international !== undefined && (
    international.isInternational !== transaction.isInternational ||
    originalCurrency?.code !== transaction.originalCurrency?.code ||
    originalAmount !== transaction.originalAmount
  );
  const fieldsChanged = edit.date.getTime() !== transaction.date.getTime() || edit.description !== transaction.description ||
    edit.amount !== transaction.amount || edit.type !== transaction.type ||
    edit.transactionSubType !== transaction.transactionSubType || edit.category !== transaction.category.id ||
    internationalChanged;
  if (!fieldsChanged) return { transaction, changed: false, classificationChanged: false };
  const { flags, classificationChanged } = reviewFlagsAfterEdit(transaction, edit, 'saved');
  const sourceFieldsChanged = edit.date.getTime() !== transaction.date.getTime() || edit.amount !== transaction.amount ||
    edit.description !== transaction.description || edit.type !== transaction.type || internationalChanged;
  const updated = transaction.cloneWith({ date: edit.date.toISOString(), description: edit.description,
    amount: edit.amount, type: edit.type, transactionSubType: edit.transactionSubType, category: edit.category,
    categorizedBy: classificationChanged ? CategorizedBy.Manual : transaction.categorizedBy,
    categoryConfidence: classificationChanged ? undefined : transaction.categoryConfidence,
    classificationIssue: classificationChanged ? undefined : transaction.classificationIssue,
    verificationConfidence: sourceFieldsChanged ? undefined : transaction.verificationConfidence,
    ...(internationalChanged && international ? {
      isInternational: international.isInternational, originalCurrency, originalAmount,
    } : {}),
    ...flags,
    ...(transaction.legacyClassification ? { legacyClassification: { ...transaction.legacyClassification, unresolved: false } } : {}) });
  const changed = JSON.stringify(updated.toJSON()) !== JSON.stringify(transaction.toJSON());
  return { transaction: changed ? updated : transaction, changed, classificationChanged };
}
