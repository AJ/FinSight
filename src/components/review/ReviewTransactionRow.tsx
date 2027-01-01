"use client";

import { memo } from "react";
import { Button } from "@/components/ui/button";
import {
  TableCell,
  TableRow,
} from "@/components/ui/table";
import { Edit2, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Transaction } from "@/types";
import { formatSubType } from "@/models/Transaction";
import { Currency } from "@/types";
import { formatBilledAmount } from "@/lib/currencyFormatter";
import { formatDate } from "@/lib/dateFormatter";
import { CategoryBadge } from "@/components/transactions/CategoryBadge";
import { InternationalTransactionIndicator } from "@/components/transactions/InternationalTransactionIndicator";
import { ReviewFlag } from '@/components/transactions/TransactionFlags';
import {
  hasHardReason,
  shouldHideReviewClassification,
} from "@/lib/review/reviewReasons";

// All confidence fields on Transaction are 0-1. Show as a rounded percent.
function confidencePct(v: number | undefined): string | null {
  return typeof v === "number" && isFinite(v) ? `${Math.round(v * 100)}%` : null;
}

// Unified grading for any confidence value, used by both the tooltip text and the row
// border: green ≥85% (not flagged), amber 50–85% (flagged low), red <50% (really low).
// 85 is the review flag threshold (VERIFICATION_FLAG_THRESHOLD), so green cleanly means
// "not flagged". One scale everywhere — the value's color never disagrees with the border.
function confidenceColor(v: number | undefined): string {
  if (typeof v !== "number" || !isFinite(v)) return "";
  if (v >= 0.85) return "text-emerald-600 dark:text-emerald-400";
  if (v >= 0.5) return "text-amber-600 dark:text-amber-400";
  return "text-red-600 dark:text-red-400";
}

interface ReviewTransactionRowProps {
  transaction: Transaction;
  currency: Currency;
  onEdit: (id: string) => void;
  onDelete: (id: string) => void;
  onReviewFlagChange: (dismiss: boolean, expected: Transaction) => void;
}

// Hard reasons that concern the subtype or category. When a row carries any of them,
// both the subtype and category cells are blanked — the values are untrustworthy
// (a guess or a conflict) and the user must re-pick them in the edit dialog. Blanked
// uniformly, not per-reason: which specific cell is wrong isn't worth tracking.
function ReviewTransactionRowInner({
  transaction,
  currency,
  onEdit,
  onDelete,
  onReviewFlagChange,
}: ReviewTransactionRowProps) {
  const hasHard = hasHardReason(transaction.reviewReasons);
  const blankCells = shouldHideReviewClassification(transaction.reviewReasons);


  const categoryPct = !blankCells ? confidencePct(transaction.categoryConfidence) : null;

  return (
    <TableRow
      className={cn(
        "border-b-2",
        hasHard && "bg-amber-500/10 dark:bg-amber-500/10 border-amber-500/50",
      )}
    >
      {/* Date */}
      <TableCell className={cn('font-mono text-center', transaction.reviewReasons.some(
        reason => reason === 'date_interpretation_uncertain' || reason === 'date_unchecked' || reason === 'date_mismatch',
      ) && 'text-amber-600 dark:text-amber-400')}>
        {formatDate(transaction.date)}
      </TableCell>

      {/* Description */}
      <TableCell>
        <div className="min-w-0 break-words">
          <div className="font-medium line-clamp-2">
            {transaction.merchant || transaction.description}
          </div>
          {transaction.merchant && (
            <div className="text-sm text-muted-foreground line-clamp-2">
              {transaction.description}
            </div>
          )}
          <InternationalTransactionIndicator transaction={transaction} />
        </div>
      </TableCell>

      {/* Amount */}
      <TableCell className="text-right pr-2">
        <span
          className={`font-mono font-semibold ${
            transaction.isCredit
              ? "text-emerald-600 dark:text-emerald-400"
              : "text-rose-600 dark:text-rose-400"
          }`}
        >
          {formatBilledAmount(transaction.signedAmount, transaction.localCurrency, currency)}
        </span>
      </TableCell>

      {/* Type */}
      <TableCell className="text-center">
        <Badge
          className={
            transaction.isCredit
              ? "bg-emerald-500 text-white hover:bg-emerald-600"
              : "bg-slate-500 text-white hover:bg-slate-600"
          }
        >
          {transaction.isCredit ? "Credit" : "Debit"}
        </Badge>
      </TableCell>

      {/* Subtype + Category — when the row has a subtype/category hard reason, the values
          are untrustworthy (a guess or a conflict). Merge the two columns into one cell with
          a single CTA; once the user picks valid values the reason clears and the cells split
          back into the subtype value + category badge below. */}
      {blankCells ? (
        <TableCell colSpan={2} className="text-center">
          <div className="flex items-center justify-center">
            <Button
              variant="outline"
              size="sm"
              onClick={() => onEdit(transaction.id)}
              className="border-amber-500/50 bg-amber-500/10 text-amber-700 hover:bg-amber-500/20 dark:border-amber-500/50 dark:bg-amber-500/10 dark:text-amber-300"
            >
              Select Subtype / Category
            </Button>
          </div>
        </TableCell>
      ) : (
        <>
          <TableCell className="text-center">
            <span className="text-sm text-muted-foreground">
              {transaction.transactionSubType
                ? formatSubType(transaction.transactionSubType)
                : ""}
            </span>
          </TableCell>
          <TableCell className="text-center">
            <div className="flex items-center justify-center">
              <CategoryBadge categoryId={transaction.category.id} />
            </div>
          </TableCell>
        </>
      )}

      {/* Actions */}
      <TableCell>
        <div className="mx-auto grid w-max grid-cols-[4.5rem_2.25rem_2.25rem] items-center gap-2">
          <div className="flex justify-center">
            <ReviewFlag transaction={transaction} onEdit={() => onEdit(transaction.id)}
              context="import" onChange={onReviewFlagChange}>
              {categoryPct && <div className="flex gap-3 font-medium">
                <span className={confidenceColor(transaction.categoryConfidence)}>Category {categoryPct}</span>
              </div>}
            </ReviewFlag>
          </div>
          <Button
            variant="ghost"
            size="icon"
            onClick={() => onEdit(transaction.id)}
          >
            <Edit2 className="w-4 h-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            onClick={() => onDelete(transaction.id)}
          >
            <Trash2 className="w-4 h-4 text-destructive" />
          </Button>
        </div>
      </TableCell>
    </TableRow>
  );
}

export const ReviewTransactionRow = memo(ReviewTransactionRowInner);
