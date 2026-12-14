import { Category, CategorizedBy, Transaction } from "@/types";
import { isValidCombo } from '@/lib/classification/subtypeCategories';

export function assertStoredClassification(transaction: Transaction): void {
  if (!transaction.transactionSubType || !isValidCombo(transaction.transactionSubType,
    transaction.category.id, transaction.type, transaction.sourceType)) {
    throw new Error('Select a type, subtype and category permitted for this bank or card transaction.');
  }
}

export function buildStoredTransactionCategoryUpdate(
  transaction: Transaction,
  categoryId: string,
  categorizedBy: CategorizedBy,
): Transaction {
  if (!Category.fromId(categoryId)) throw new Error('Select a known category.');
  const updated = Transaction.fromJSON({
    ...transaction.toJSON(),
    category: (Category.fromId(categoryId) ?? transaction.category).id,
    categorizedBy,
  });
  assertStoredClassification(updated);
  return updated;
}
