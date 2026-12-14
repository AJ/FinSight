
import { debugLog } from '@/lib/utils/debug';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { useTransactionHydrationStatus } from './transactionHydrationStatus';
import { Transaction, Category, CategorizedBy, SourceType } from '@/types';
import { assertValidTransactionSource } from '@/models/Transaction';
import { AnomalyType } from '@/models/AnomalyType';
import { useSettingsStore } from './settingsStore';
import { deduplicateTransactions } from '@/lib/transactionUtils';
import { buildDuplicateConcernChange, buildReviewFlagChange, clearImportDuplicateFinding, duplicateConcernIsActive,
  needsAttention, type ReviewReason } from '@/lib/review/reviewReasons';
import {
  buildStoredTransactionCategoryUpdate,
  assertStoredClassification,
} from '@/lib/services/storedTransactionEditService';
import { buildSavedTransactionEdit, type SavedTransactionEdit } from '@/lib/services/transactionEdit';
import { teachMerchantRuleFromTransaction } from '@/lib/services/merchantRuleService';
import { migrateTransactionCategories } from '@/lib/analytics/migration';
import { useMerchantRuleStore } from './merchantRuleStore';
import type { BankStatementSummary } from '@/models/BankStatementSummary';
import { selectBankBalance } from '@/lib/statements/statementDates';
import { logCurrencyEvidence } from '@/lib/parsers/currencyEvidence';
import { anomalyInputsEqual, detectAnomalies } from '@/lib/anomaly/detector';
import { useRecurringStore } from './recurringStore';
import '@/lib/categorization/categories'; // Ensure categories are registered before store hydrates

/**
 * Ensure a value is a proper Date object.
 * Zustand persist serializes Date → string; this converts it back.
 */
function toDate(v: Date | string): Date {
  return v instanceof Date ? v : new Date(v);
}

/** Rehydrate transactions from JSON to Transaction class instances */
function rehydrateTransactions(txns: Transaction[]): Transaction[] {
  return txns.map((t) => {
    if (t instanceof Transaction) {
      return clearImportDuplicateFinding(Transaction.fromJSON({
        ...t.toJSON(),
        date: toDate(t.date).toISOString(),
      }));
    }
    // Otherwise reconstruct from JSON-like object
    const json = t as unknown as Parameters<typeof Transaction.fromJSON>[0];
    // Unlike a temporary working copy, this plain object came from persistence.
    // Preserve a genuinely missing old receipt purpose instead of defaulting it.
    const restored = migrateTransactionCategories(json, { fromStorage: true });
    return clearImportDuplicateFinding(Transaction.fromJSON({
      ...json,
      date: toDate(json.date as Date | string).toISOString(),
      category: restored.categoryId,
      transactionSubType: restored.transactionSubType,
      legacyClassification: restored.legacyClassification,
    }, useSettingsStore.getState().currency));
  });
}

/** Persistence publishes memory before writing; restore the previous rows on failure. */
function persistRows(setRows: (rows: Transaction[]) => void, previous: Transaction[], next: Transaction[]) {
  try { setRows(next); } catch (error) {
    try { setRows(previous); } catch (rollbackError) {
      throw new Error('The change could not be saved. The previous values were restored in this session; browser storage remains unavailable.',
        { cause: new AggregateError([error, rollbackError]) });
    }
    throw new Error('The change could not be saved. Your previous transaction values were restored.', { cause: error });
  }
}

/** Calculate before publication so the edit and all affected flags share one save/rollback. */
function prepareTransactionRows(previous: Transaction[], next: Transaction[]): Transaction[] {
  return anomalyInputsEqual(previous, next) ? next : detectAnomalies(next, previous);
}

/** A toast callback owns the snapshot after its action, not a later recalculation. */
function assertCurrentFlagAction(current: Transaction, expected?: Transaction) {
  if (expected && current !== expected) {
    throw new Error('This transaction changed. Reopen its flag to review the current details.');
  }
}

interface TransactionStore {
  transactions: Transaction[];
  bankSummaries: BankStatementSummary[];
  selectedIds: string[];
  isCategorizing: boolean;
  categorizeProgress: string;
  addTransactions: (txns: Transaction[], options?: { skipDedup?: boolean }) => void;
  updateTransaction: (id: string, updates: Partial<Transaction>) => void;
  replaceTransactions: (transactions: Transaction[]) => void;
  refreshAnomalies: () => void;
  editTransaction: (expected: Transaction, edit: SavedTransactionEdit) => { changed: boolean; ruleWarning?: string };
  deleteTransaction: (id: string) => void;
  clearAll: () => void;
  addBankSummary: (summary: BankStatementSummary) => void;
  getMostRecentBalance: () => { closing: number; date: Date | null } | null;
  // Selection actions
  toggleSelection: (id: string) => void;
  selectAll: () => void;
  clearSelection: () => void;
  setSelectedIds: (ids: string[]) => void;
  // Category actions
  updateCategory: (id: string, categoryId: string, categorizedBy?: CategorizedBy) => void;
  getTransactionsNeedingReview: () => Transaction[];
  // Anomaly actions
  dismissAnomaly: (id: string, expected?: Transaction, excludeDuplicate?: boolean) => void;
  restoreAnomaly: (id: string, expected?: Transaction, excludeDuplicate?: boolean) => void;
  setReviewFlagDismissed: (id: string, dismissed: boolean, expected?: Transaction, excludedReasons?: readonly ReviewReason[]) => void;
  setDuplicateConcernDismissed: (id: string, dismissed: boolean, expected?: Transaction) => void;
  hasFileImported: (hash: string) => {
    alreadyImported: boolean;
    sourceType?: SourceType;
  };
}

export const useTransactionStore = create<TransactionStore>()(
  persist(
    (set, get) => ({
      transactions: [],
      bankSummaries: [],
      selectedIds: [],
      isCategorizing: false,
      categorizeProgress: '',

      addTransactions: (txns, options) =>
        set((state) => {
          // Validate the whole incoming batch before deduplication or state changes.
          for (const txn of txns) assertValidTransactionSource(txn.sourceType);
          const rehydrated = rehydrateTransactions(txns);
          const toAdd = options?.skipDedup
            ? rehydrated
            : deduplicateTransactions(rehydrated, state.transactions);
          if (toAdd.length < rehydrated.length) {
            debugLog({ file: 'lib/store/transactionStore.ts', method: 'addTransactions' }, `[Store] Filtered ${rehydrated.length - toAdd.length} duplicate transaction(s)`);
          }
          logCurrencyEvidence('ledger accepted', toAdd);
          return {
            transactions: [...state.transactions, ...toAdd],
          };
        }),

      // TODO: Retire this patch action once the committed Transactions page uses
      // replaceTransactions for recategorization. Move its tests to the live save paths first.
      updateTransaction: (id, updates) => {
        // Omitted source preserves legacy data; an explicit replacement must be valid.
        if (Object.hasOwn(updates, 'sourceType')) assertValidTransactionSource(updates.sourceType);
        const previous = get().transactions;
        const next = previous.map((txn) => {
            if (txn.id !== id) return txn;

            // Accept either Category instance or category ID string from callers.
            const resolvedCategory = (() => {
              const incoming = updates.category as unknown;
              if (typeof incoming === 'string') {
                return Category.fromId(incoming) ?? txn.category;
              }
              if (incoming instanceof Category) {
                return incoming;
              }
              return txn.category;
            })();

            const updated = Transaction.fromJSON({
              ...txn.toJSON(),
              id: updates.id ?? txn.id,
              date: updates.date
                ? toDate(updates.date).toISOString()
                : txn.date.toISOString(),
              description: updates.description ?? txn.description,
              amount: updates.amount ?? txn.amount,
              type: updates.type ?? txn.type,
              category: resolvedCategory.id,
              balance: updates.balance ?? txn.balance,
              merchant: updates.merchant ?? txn.merchant,
              originalText: updates.originalText ?? txn.originalText,
              categoryConfidence:
                updates.categoryConfidence ?? txn.categoryConfidence,
              categorizedBy: updates.categorizedBy ?? txn.categorizedBy,
              reviewReasons: updates.reviewReasons ?? txn.reviewReasons,
              sourceType: updates.sourceType ?? txn.sourceType,
              statementId: updates.statementId ?? txn.statementId,
              cardIssuer: updates.cardIssuer ?? txn.cardIssuer,
              cardLastFour: updates.cardLastFour ?? txn.cardLastFour,
              cardHolder: updates.cardHolder ?? txn.cardHolder,
              localCurrency: updates.localCurrency ?? txn.localCurrency,
              originalCurrency: updates.originalCurrency ?? txn.originalCurrency,
              originalAmount: updates.originalAmount ?? txn.originalAmount,
              isInternational: updates.isInternational ?? txn.isInternational,
              isAnomaly: updates.isAnomaly ?? txn.isAnomaly,
              anomalyTypes: updates.anomalyTypes ?? txn.anomalyTypes,
              anomalyDetails: updates.anomalyDetails ?? txn.anomalyDetails,
              anomalyDismissed:
                updates.anomalyDismissed ?? txn.anomalyDismissed,
              dismissedAnomalyTypes: updates.dismissedAnomalyTypes ?? txn.dismissedAnomalyTypes,
              transactionSubType:
                updates.transactionSubType ?? txn.transactionSubType,
              suggestedCategory:
                updates.suggestedCategory ?? txn.suggestedCategory,
              llmConfidence: updates.llmConfidence ?? txn.llmConfidence, // Preserve extraction confidence on edits.
              verificationConfidence:
                updates.verificationConfidence ?? txn.verificationConfidence,
              sourceLine: updates.sourceLine ?? txn.sourceLine,
              classificationIssue: updates.classificationIssue ?? txn.classificationIssue,
              dismissedReviewReasons: updates.dismissedReviewReasons ?? txn.dismissedReviewReasons,
              legacyClassification: updates.legacyClassification ?? txn.legacyClassification,
            });
            if (['type', 'category', 'transactionSubType', 'sourceType'].some(field => Object.hasOwn(updates, field))) {
              assertStoredClassification(updated);
            }
            return updated;
          });
        persistRows(transactions => set({ transactions }), previous, prepareTransactionRows(previous, next));
      },

      replaceTransactions: (next) => {
        const previous = get().transactions;
        if (next === previous) return;
        persistRows(transactions => set({ transactions }), previous, prepareTransactionRows(previous, next));
      },

      refreshAnomalies: () => {
        const previous = get().transactions;
        if (previous.length === 0) return;
        persistRows(transactions => set({ transactions }), previous, detectAnomalies(previous));
      },

      editTransaction: (expected, edit) => {
        const current = get().transactions.find(transaction => transaction.id === expected.id);
        if (!current) throw new Error('This transaction no longer exists. Close the editor and refresh the list.');
        if (JSON.stringify(current.toJSON()) !== JSON.stringify(expected.toJSON())) {
          throw new Error('This transaction changed while you were editing. Reopen it to review the latest values.');
        }
        const result = buildSavedTransactionEdit(current, edit);
        if (!result.changed) return { changed: false };
        const previous = get().transactions;
        persistRows(transactions => set({ transactions }), previous,
          prepareTransactionRows(previous,
            previous.map(transaction => transaction.id === current.id ? result.transaction : transaction)));
        if (result.classificationChanged) {
          const rulesBefore = useMerchantRuleStore.getState().rules;
          try { teachMerchantRuleFromTransaction(result.transaction); } catch {
            try { useMerchantRuleStore.setState({ rules: rulesBefore }); } catch {
              return { changed: true, ruleWarning: 'Transaction saved. The merchant rule could not be saved or restored in browser storage.' };
            }
            return { changed: true, ruleWarning: 'Transaction saved, but its merchant rule could not be updated.' };
          }
        }
        return { changed: true };
      },

      deleteTransaction: (id) => {
        const previous = get().transactions;
        const next = previous.filter(transaction => transaction.id !== id);
        if (next.length === previous.length) return;
        persistRows(transactions => set({ transactions }), previous, prepareTransactionRows(previous, next));
      },

      clearAll: () => set({ transactions: [], bankSummaries: [], selectedIds: [] }),

      addBankSummary: (summary) =>
        set((state) => {
          const existing = state.bankSummaries.find(
            (s) => s.sourceFileHash && s.sourceFileHash === summary.sourceFileHash,
          );
          if (existing) return state;
          return { bankSummaries: [...state.bankSummaries, summary] };
        }),

      getMostRecentBalance: () => {
        const selected = selectBankBalance(get().bankSummaries);
        return selected.statement?.closingBalance != null ? { closing: selected.statement.closingBalance, date: selected.evidence.date } : null;
      },

      // Selection actions
      toggleSelection: (id) =>
        set((state) => ({
          selectedIds: state.selectedIds.includes(id)
            ? state.selectedIds.filter((sid) => sid !== id)
            : [...state.selectedIds, id],
        })),

      selectAll: () =>
        set((state) => ({
          selectedIds: state.transactions.map((txn) => txn.id),
        })),

      clearSelection: () => set({ selectedIds: [] }),

      setSelectedIds: (ids) => set({ selectedIds: ids }),

      // Category actions
      // TODO: Retire this action once the committed Transactions page uses editTransaction
      // for manual changes. Check callers of buildStoredTransactionCategoryUpdate at that point.
      updateCategory: (id, categoryId, categorizedBy = CategorizedBy.Manual) => {
        const currentTransaction = get().transactions.find((txn) => txn.id === id);
        if (!currentTransaction) {
          return;
        }

        if (categorizedBy === CategorizedBy.Manual) {
          get().editTransaction(currentTransaction, {
            date: currentTransaction.date, description: currentTransaction.description, amount: currentTransaction.amount,
            type: currentTransaction.type, transactionSubType: currentTransaction.transactionSubType, category: categoryId,
            dismissedReviewReasons: [...currentTransaction.dismissedReviewReasons],
          });
          return;
        }
        const updatedTransaction = buildStoredTransactionCategoryUpdate(currentTransaction, categoryId, categorizedBy);

        get().replaceTransactions(get().transactions.map(transaction =>
          transaction.id === id ? updatedTransaction : transaction));
      },

      getTransactionsNeedingReview: () => {
        return get().transactions.filter((txn) => needsAttention(txn.reviewReasons));
      },

      // Anomaly actions
      dismissAnomaly: (id, expected, excludeDuplicate = false) => {
        const previous = get().transactions;
        const current = previous.find(transaction => transaction.id === id);
        if (!current?.isAnomaly) throw new Error('This anomaly is no longer present. Refresh the list.');
        assertCurrentFlagAction(current, expected);
        if (excludeDuplicate) {
          const types = (current.anomalyTypes ?? []).filter(type => type !== AnomalyType.Duplicate);
          if (!types.length) return;
          const dismissed = new Set(current.dismissedAnomalyTypes);
          types.forEach(type => dismissed.add(type));
          persistRows(transactions => set({ transactions }), previous,
            previous.map(transaction => transaction.id === id
              ? transaction.cloneWith({ dismissedAnomalyTypes: [...dismissed] }) : transaction));
          return;
        }
        if (current.anomalyDismissed) return;
        persistRows(transactions => set({ transactions }), previous,
          previous.map(transaction => transaction.id === id ? transaction.cloneWith({ anomalyDismissed: true }) : transaction));
      },

      restoreAnomaly: (id, expected, excludeDuplicate = false) => {
        const previous = get().transactions;
        const current = previous.find(transaction => transaction.id === id);
        if (!current?.isAnomaly) throw new Error('This anomaly is no longer present. Refresh the list.');
        assertCurrentFlagAction(current, expected);
        if (excludeDuplicate) {
          const types = (current.anomalyTypes ?? []).filter(type => type !== AnomalyType.Duplicate);
          if (!types.length) return;
          const dismissed = new Set(current.anomalyDismissed ? current.anomalyTypes : current.dismissedAnomalyTypes);
          types.forEach(type => dismissed.delete(type));
          persistRows(transactions => set({ transactions }), previous,
            previous.map(transaction => transaction.id === id
              ? transaction.cloneWith({ anomalyDismissed: false, dismissedAnomalyTypes: [...dismissed] }) : transaction));
          return;
        }
        if (!current.anomalyDismissed) return;
        persistRows(transactions => set({ transactions }), previous,
          previous.map(transaction => transaction.id === id ? transaction.cloneWith({ anomalyDismissed: false }) : transaction));
      },

      setReviewFlagDismissed: (id, dismissed, expected, excludedReasons = []) => {
        const previous = get().transactions;
        const current = previous.find(transaction => transaction.id === id);
        if (!current) throw new Error('This transaction no longer exists. Refresh the list.');
        assertCurrentFlagAction(current, expected);
        const updated = buildReviewFlagChange(current, dismissed, 'saved', excludedReasons);
        if (updated === current) return;
        persistRows(transactions => set({ transactions }), previous,
          previous.map(transaction => transaction.id === id ? updated : transaction));
      },

      setDuplicateConcernDismissed: (id, dismissed, expected) => {
        const previous = get().transactions;
        const current = previous.find(transaction => transaction.id === id);
        if (!current) throw new Error('This transaction no longer exists. Refresh the list.');
        assertCurrentFlagAction(current, expected);
        if (duplicateConcernIsActive(current) === !dismissed) return;
        const updated = buildDuplicateConcernChange(current, dismissed);
        persistRows(transactions => set({ transactions }), previous,
          previous.map(transaction => transaction.id === id ? updated : transaction));
      },

      hasFileImported: (hash) => {
        const matching = get().transactions.filter(
          (txn) => txn.sourceFileHash === hash
        );
        if (matching.length === 0) {
          return { alreadyImported: false };
        }
        return {
          alreadyImported: true,
          sourceType: matching[0].sourceType ?? undefined,
        };
      },
    }),
    {
      name: 'transaction-storage',
      version: 4,
      onRehydrateStorage: () => (_state, error) => {
        useTransactionHydrationStatus.getState().setFailed(error !== undefined);
      },
      migrate: (persistedState, version) => {
        const state = persistedState as Record<string, unknown>;
        if (version < 3 && !state.bankSummaries) {
          state.bankSummaries = [];
        }
        // Classification uses the shared resolver at the persisted boundary and
        // in Transaction.fromJSON. Do not rewrite aliases with independent
        // version-specific rules first: that loses their original evidence.
        return persistedState;
      },
      merge: (persistedState, currentState) => {
        const merged = { ...currentState, ...(persistedState as Partial<typeof currentState>) };
        if (merged.transactions) {
          merged.transactions = rehydrateTransactions(merged.transactions);
          logCurrencyEvidence('ledger rehydrated', merged.transactions);
        }
        return merged;
      },
    }
  )
);

// Covers imports, saved edits, recategorization, deletion, rollback and hydration.
// The recurring store ignores unchanged detection inputs (including flag writes).
if (typeof window !== 'undefined') {
  useTransactionStore.subscribe((state, previous) => {
    if (state.transactions !== previous.transactions) {
      useRecurringStore.getState().scanTransactions(state.transactions);
    }
  });
  useRecurringStore.getState().scanTransactions(useTransactionStore.getState().transactions);
  useRecurringStore.persist.onFinishHydration(() => {
    useRecurringStore.getState().scanTransactions(useTransactionStore.getState().transactions, { force: true });
  });
}
