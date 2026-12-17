import { formatSubType, type Transaction } from '@/models/Transaction';
import { SourceType } from '@/models/SourceType';
import { TRANSACTION_SUB_TYPES } from '@/models/TransactionSubType';
import { categoriesFor } from '@/lib/classification/subtypeCategories';
import { validateRecordedTransactionSource } from './reviewReasons';

// Only restored rows whose purpose was withheld from accounting belong here.
// A Review flag alone can also mean a date check or a pending import decision.
export function needsSavedClassification(row: Transaction): boolean {
  return row.legacyClassification?.unresolved === true && !row.transactionSubType;
}

export function classificationGuidance(row: Transaction): string {
  return validateRecordedTransactionSource(row.sourceType) ??
    'Check your statement, then select the correct subtype and category.';
}

export function classificationExplanation(row: Transaction): string {
  const original = row.legacyClassification?.subtype;
  const subtype = TRANSACTION_SUB_TYPES.find(value => value === original);
  const choices = subtype && categoriesFor(subtype, row.type, row.sourceType);
  const conflict = subtype && choices?.length && !choices.some(c => c.id === row.category.id)
    ? `The ${formatSubType(subtype)} subtype conflicts with the ${row.category.name} category.`
    : undefined;
  if (row.sourceType === SourceType.CreditCard) {
    if (row.isDebit) {
      return (conflict ?? 'FinSight couldn’t identify the subtype of this card debit.') +
        ' It’s excluded from spending until you classify it.';
    }
    return (conflict ?? 'FinSight couldn’t identify the subtype of this card credit.') +
      ' It doesn’t reduce spending or count as a card payment.';
  }
  if (row.sourceType === SourceType.Bank) {
    if (row.isCredit) {
      const reason = subtype === 'purchase' ? 'This bank credit was saved as a purchase.'
        : conflict ?? 'FinSight couldn’t determine the purpose of this bank credit.';
      return reason + ' It counts as money received, but it doesn’t add to income or reduce spending.';
    }
    return (conflict ?? 'FinSight couldn’t determine the purpose of this bank debit.') +
      ' This payment counts as money paid out, but it’s excluded from spending and investments.';
  }
  return 'This transaction is excluded from spending, income and bank cash flow.';
}
