import { Category } from '@/models/Category';
import { SourceType } from '@/models/SourceType';
import { TransactionType } from '@/models/TransactionType';
import { normalizeTransactionSubType, type TransactionSubType, type LegacyClassificationEvidence } from '@/models/TransactionSubType';
import { categoriesFor, isValidCombo } from '@/lib/classification/subtypeCategories';
import '@/lib/categorization/categories';

export interface MigratableTransaction {
  category?: string | { id: string };
  transactionSubType?: string;
  sourceType?: string;
  type?: string;
  legacyClassification?: LegacyClassificationEvidence;
}

export interface MigrationResult {
  categoryId: string;
  transactionSubType: TransactionSubType | undefined;
  unresolved: boolean;
  legacyClassification?: LegacyClassificationEvidence;
}

const GENERIC_MOVEMENT_ALIASES = new Set(['deposit', 'transfer', 'transfer_in', 'transfer_out']);
// These categories establish a financial purpose; Other/Loans/Transfer do not.
const RECEIPT_CATEGORY_SUBTYPES: Readonly<Record<string, TransactionSubType>> = {
  income: 'income', interest: 'interest', cashback: 'rewards',
  investment: 'investment', dividends: 'investment', cc_bill_payment: 'debt',
};

/** One resolver for every stored-data entry point. Never classifies by narration. */
export function migrateTransactionCategories(txn: MigratableTransaction, options: { fromStorage?: boolean } = {}): MigrationResult {
  const originalCategory = typeof txn.category === 'string' ? txn.category : txn.category?.id ?? '';
  const originalSubtype = txn.transactionSubType ?? '';
  const categoryAlias = originalCategory === 'salary' ? 'income' : originalCategory;
  const suppliedCategory = Category.fromId(categoryAlias);
  let categoryId = suppliedCategory?.id ?? Category.DEFAULT_ID;
  let subtype = normalizeTransactionSubType(originalSubtype);
  let unresolved = txn.legacyClassification?.unresolved ?? false;
  const source = txn.sourceType === SourceType.Bank ? SourceType.Bank
    : txn.sourceType === SourceType.CreditCard ? SourceType.CreditCard : undefined;
  const direction = txn.type === TransactionType.Debit ? TransactionType.Debit
    : txn.type === TransactionType.Credit ? TransactionType.Credit : undefined;

  // A prior unresolved receipt must not become an Income default on its next load.
  if (txn.legacyClassification?.unresolved && !originalSubtype) {
    unresolved = true;
    subtype = undefined;
  } else if (GENERIC_MOVEMENT_ALIASES.has(originalSubtype) || (options.fromStorage && !originalSubtype)) {
    const candidate = RECEIPT_CATEGORY_SUBTYPES[categoryId];
    subtype = candidate && source && direction && isValidCombo(candidate, categoryId, direction, source)
      ? candidate : undefined;
    unresolved = !subtype;
  }
  if (!subtype && (options.fromStorage ||
    (originalSubtype && source === SourceType.Bank && direction === TransactionType.Credit))) unresolved = true;

  // Recover a missing/obsolete category only when the saved subtype has one
  // permitted category. Debt, purchases and charge categories can be ambiguous.
  if (!suppliedCategory && subtype) {
    const choices = source && direction ? categoriesFor(subtype, direction, source) : [];
    if (choices.length === 1) categoryId = choices[0].id;
    else unresolved = true;
  }
  // A current subtype spelling can still contradict the saved source, type
  // or category. Temporary import rows may still be awaiting classification.
  if (subtype && (options.fromStorage || originalSubtype !== subtype) &&
    (!source || !direction || !isValidCombo(subtype, categoryId, direction, source))) unresolved = true;

  // Keep the original fields as evidence below. An active subtype would make
  // analytics count an unconfirmed purchase, repayment or refund on reload.
  if (options.fromStorage && unresolved) subtype = undefined;
  const changed = categoryId !== originalCategory || subtype !== (originalSubtype || undefined);
  const evidence = txn.legacyClassification
    ? { ...txn.legacyClassification, unresolved: txn.legacyClassification.unresolved || unresolved }
    : changed || unresolved
      ? { ...(originalSubtype ? { subtype: originalSubtype } : {}), ...(originalCategory ? { category: originalCategory } : {}), unresolved }
      : undefined;
  return { categoryId, transactionSubType: subtype, unresolved,
    ...(evidence ? { legacyClassification: evidence } : {}) };
}
