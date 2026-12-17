import type { Transaction } from '@/models/Transaction';
import type { SavedTransactionEdit } from '@/lib/services/transactionEdit';

export function savedEditOf(transaction: Transaction): SavedTransactionEdit {
  return { date: transaction.date, description: transaction.description, amount: transaction.amount,
    type: transaction.type, transactionSubType: transaction.transactionSubType, category: transaction.category.id,
    dismissedReviewReasons: [...transaction.dismissedReviewReasons] };
}
