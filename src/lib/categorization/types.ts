import type { SourceType, Transaction } from "@/types";
import type { TransactionSubType } from "@/models/Transaction";
import type { CategorizedBy } from "@/models/CategorizedBy";
import type { ReviewReason } from "@/lib/review/reviewReasons";
import type { ClassificationIssue } from '@/models/Transaction';

export type CategorizationSource = "rule" | "ai" | "keyword";

export interface ResolvedCategorizationResult {
  classificationStatus?: "resolved"; // Older responses and keyword fallbacks omit status.
  id: string;
  category: string;
  confidence: number;
  source: CategorizationSource;
  transactionSubType?: TransactionSubType; // classification is the subtype authority
  classificationIssue?: ClassificationIssue;
}

export interface UnresolvedCategorizationResult {
  classificationStatus: "unresolved";
  id: string;
  source: "ai";
  categoryConflict?: boolean;
  reason?: string; // Older saved/test responses may lack it; new batch responses require it.
  category?: never;
  confidence?: never;
  transactionSubType?: never;
}

export type CategorizationResult = ResolvedCategorizationResult | UnresolvedCategorizationResult;

export interface CategorizationProgress {
  total: number;
  processed: number;
  current: number;
}

export interface CategorizationTransactionInput {
  id: string;
  description: string;
  amount: number;
  type: "credit" | "debit";
  merchant?: string;
  sourceType?: SourceType;
  transactionSubType?: TransactionSubType;
  categoryId?: string;
  categorizedBy?: CategorizedBy;
  reviewReasons?: readonly ReviewReason[];
}

export function toCategorizationInput(
  transaction: Transaction
): CategorizationTransactionInput {
  return {
    id: transaction.id,
    description: transaction.description,
    amount: transaction.amount,
    type: transaction.type,
    merchant: transaction.merchant,
    sourceType: transaction.sourceType,
    transactionSubType: transaction.transactionSubType,
    categoryId: transaction.category.id,
    categorizedBy: transaction.categorizedBy,
    reviewReasons: transaction.reviewReasons,
  };
}
