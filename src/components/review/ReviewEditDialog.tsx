"use client";

import type { Transaction } from '@/types';
import { TransactionEditDialog } from '@/components/transactions/TransactionEditDialog';

/** Existing staged-review contract; saved-row persistence belongs to the other caller. */
export function ReviewEditDialog(props: {
  transaction: Transaction | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (id: string, updates: Record<string, unknown>) => void;
}) {
  return <TransactionEditDialog {...props} />;
}
