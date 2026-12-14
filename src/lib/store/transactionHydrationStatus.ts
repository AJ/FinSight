import { create } from 'zustand';

// Kept outside the persisted ledger: a failed JSON read must never write over
// the damaged value before the user chooses how to recover.
export const useTransactionHydrationStatus = create<{
  failed: boolean;
  setFailed: (failed: boolean) => void;
}>((set) => ({
  failed: false,
  setFailed: (failed) => set({ failed }),
}));
