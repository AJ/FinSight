import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { RecurringPayment, detectRecurringPayments, merchantsMatch, DEFAULT_DETECTION_CONFIG } from '@/lib/recurring';
import { Transaction } from '@/types';
import { debugError } from '@/lib/utils/debug';
import { hasRole } from '@/lib/analytics';

/** Rehydrate Date objects from JSON strings */
function toDate(v: Date | string): Date {
  return v instanceof Date ? v : new Date(v);
}

/** Rehydrate all date fields in recurring payments */
function rehydrateDates(payments: RecurringPayment[]): RecurringPayment[] {
  return payments.map((p) => ({
    ...p,
    firstSeen: toDate(p.firstSeen),
    lastSeen: toDate(p.lastSeen),
    nextExpectedDate: p.nextExpectedDate ? toDate(p.nextExpectedDate) : undefined,
  }));
}

// Track transactions that user has marked as "not recurring"
interface ExcludedMerchant {
  normalizedName: string;
  excludedAt: Date;
}

function rehydrateExcludedMerchants(
  merchants: ExcludedMerchant[]
): ExcludedMerchant[] {
  return merchants.map((merchant) => ({
    ...merchant,
    excludedAt: toDate(merchant.excludedAt),
  }));
}

interface RecurringStore {
  recurringPayments: RecurringPayment[];
  excludedMerchants: ExcludedMerchant[];
  lastScanned: Date | null;
  isScanning: boolean;
  scanError: string | null;

  // Actions
  scanTransactions: (transactions: Transaction[], options?: { force?: boolean }) => void;
  updatePayment: (id: string, updates: Partial<RecurringPayment>) => void;
  markAsNotRecurring: (id: string, normalizedName: string) => void;
  clearExcludedMerchants: () => void;
  clearAll: () => void;
  getTotalMonthlyRecurring: () => number;
}

export const useRecurringStore = create<RecurringStore>()(
  persist(
    (set, get) => {
      // A single successful snapshot is shared by automatic and explicit callers.
      // It is not persisted; restored caches must be checked against actual rows.
      let lastInputKey: string | null = null;
      return ({
      recurringPayments: [],
      excludedMerchants: [],
      lastScanned: null,
      isScanning: false,
      scanError: null,

      scanTransactions: (transactions, options) => {
        if (get().isScanning) return;
        try {
          const now = new Date();
          const excluded = get().excludedMerchants.map(e => e.normalizedName.toLowerCase());
          const key = JSON.stringify([now.getFullYear(), now.getMonth(), now.getDate(), excluded,
            transactions.filter(row => hasRole(row, 'spend')).map(row => [row.id, row.date.getTime(),
              row.amount, row.description, row.merchant, row.category.id, row.localCurrency.code])]);
          if (!options?.force && get().lastScanned && !get().scanError && key === lastInputKey) return;

          // Run detection
          const detected = detectRecurringPayments(transactions, DEFAULT_DETECTION_CONFIG);

          // Filter out excluded merchants
          const filtered = detected.filter(p =>
            !excluded.some(ex => merchantsMatch(p.merchantName, ex)));

          set({
            recurringPayments: filtered,
            lastScanned: new Date(),
            isScanning: false,
            scanError: null,
          });
          lastInputKey = key;
        } catch (error) {
          debugError({ file: 'lib/store/recurringStore.ts', method: 'scanTransactions', sensitive: true }, 'RecurringStore', 'Scan failed:', error);
          // Retain the last cache for diagnosis, but never present it as current.
          try {
            set({ isScanning: false, scanError: 'Recurring payments could not be recalculated. Try Rescan.' });
          } catch (storageError) {
            debugError({ file: 'lib/store/recurringStore.ts', method: 'scanTransactions', sensitive: true }, 'RecurringStore', 'Could not persist scan failure:', storageError);
          }
        }
      },

      updatePayment: (id, updates) =>
        set((state) => ({
          recurringPayments: state.recurringPayments.map((p) =>
            p.id === id ? { ...p, ...updates } : p
          ),
        })),

      markAsNotRecurring: (id, normalizedName) =>
        set((state) => {
          // Removing a result makes the previous scan stale even if exclusions
          // are cleared again before the next scan.
          lastInputKey = null;
          // Add to excluded list
          const newExcluded: ExcludedMerchant = {
            normalizedName: normalizedName.toLowerCase(),
            excludedAt: new Date(),
          };

          // Remove from recurring payments
          const filtered = state.recurringPayments.filter(p => p.id !== id);

          return {
            recurringPayments: filtered,
            excludedMerchants: [...state.excludedMerchants, newExcluded],
          };
        }),

      clearExcludedMerchants: () =>
        set({ excludedMerchants: [] }),

      clearAll: () =>
        { lastInputKey = null; set({
          recurringPayments: [],
          excludedMerchants: [],
          lastScanned: null,
          isScanning: false,
          scanError: null,
        }); },

      getTotalMonthlyRecurring: () => {
        if (get().scanError) return NaN;
        const { recurringPayments } = get();
        return recurringPayments
          .filter(p => p.isActive)
          .reduce((sum, p) => {
            // Convert to monthly equivalent
            let monthlyAmount = p.amount;
            switch (p.frequency) {
              case 'weekly':
                monthlyAmount = p.amount * 4.33;
                break;
              case 'quarterly':
                monthlyAmount = p.amount / 3;
                break;
              case 'yearly':
                monthlyAmount = p.amount / 12;
                break;
            }
            return sum + monthlyAmount;
          }, 0);
      },
    }); },
    {
      name: 'recurring-storage',
      partialize: ({ recurringPayments, excludedMerchants, lastScanned }) => ({ recurringPayments, excludedMerchants, lastScanned }),
      merge: (persistedState, currentState) => {
        const merged = { ...currentState, ...(persistedState as Partial<typeof currentState>), isScanning: false, scanError: null };

        if (merged.recurringPayments) {
          merged.recurringPayments = rehydrateDates(merged.recurringPayments);
        }
        if (merged.excludedMerchants) {
          merged.excludedMerchants = rehydrateExcludedMerchants(merged.excludedMerchants);
        }
        if (merged.lastScanned) {
          merged.lastScanned = toDate(merged.lastScanned);
        }

        return merged;
      },
    }
  )
);
