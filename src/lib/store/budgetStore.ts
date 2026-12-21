import { create, type StateCreator } from 'zustand';
import { persist } from 'zustand/middleware';
import { BudgetPeriod, BudgetAllocation, Transaction, type Currency } from '@/types';
import { computeBudgetProgress } from '@/lib/budget/progressCalculation';
import { wholeBudgetAmount, splitBudgetUnits, BudgetAmountError } from '@/lib/budget/allocationMoney';

interface BudgetStore {
  periods: Record<string, BudgetPeriod>;
  notifications: {
    dismissedNoBudget: string | null;
    dismissedEOM: string | null;
  };

  getPeriod: (month: string) => BudgetPeriod | null;
  setIncome: (month: string, amount: number) => void;
  setAllocation: (month: string, categoryId: string, amount: number) => void;
  removeAllocation: (month: string, categoryId: string) => void;
  addCategory: (month: string, categoryId: string) => void;
  hideCategory: (month: string, categoryId: string) => void;
  savePlan: (month: string, plan: Pick<BudgetPeriod, 'income' | 'allocations' | 'hiddenCategories'>) => void;
  savePeriod: (month: string) => void;
  deletePeriod: (month: string) => void;
  clearAll: () => void;
  autoDistribute: (month: string, projectedSpending: Record<string, number>, currency: Currency) => void;
  dismissNotification: (type: 'noBudget' | 'eom', month: string) => void;
  computeProgress: (month: string, transactions: Transaction[], currency: Currency) => ReturnType<typeof computeBudgetProgress>;
}

type PersistedBudgetState = Pick<BudgetStore, 'periods' | 'notifications'>;

const BUDGET_STORAGE_NAME = 'budget-storage';
const BUDGET_STORAGE_VERSION = 0;

/** Write the exact persisted Budget shape before publishing saved state. */
function writeBudgetState(next: PersistedBudgetState): void {
  if (typeof window === 'undefined') throw new Error('Budget browser storage is unavailable.');
  window.localStorage.setItem(BUDGET_STORAGE_NAME, JSON.stringify({
    state: next,
    version: BUDGET_STORAGE_VERSION,
  }));
}

const workingState: Record<string, Partial<BudgetPeriod>> = {};

function getOrCreateWorking(month: string, periods: Record<string, BudgetPeriod>): Partial<BudgetPeriod> & { month: string } {
  const existing = periods[month];
  const working = workingState[month];
  return {
    month,
    income: working?.income ?? existing?.income ?? null,
    allocations: working?.allocations ?? existing?.allocations ?? [],
    hiddenCategories: working?.hiddenCategories ?? existing?.hiddenCategories ?? [],
    createdAt: existing?.createdAt ?? new Date().toISOString(),
    updatedAt: existing?.updatedAt ?? new Date().toISOString(),
  };
}

const budgetCreator: StateCreator<BudgetStore, [], [['zustand/persist', BudgetStore]]> =
  (rawSet, get, api) => {
    // Zustand persist publishes before writing. Saved Budget changes do the reverse.
    const commit = (next: PersistedBudgetState) => {
      writeBudgetState(next);
      rawSet(next);
    };
    return persist<BudgetStore>(
      () => ({
      periods: {},
      notifications: {
        dismissedNoBudget: null,
        dismissedEOM: null,
      },

      getPeriod: (month) => get().periods[month] ?? null,

      setIncome: (month, amount) => {
        const working = getOrCreateWorking(month, get().periods);
        working.income = amount;
        workingState[month] = working;
      },

      setAllocation: (month, categoryId, amount) => {
        const working = getOrCreateWorking(month, get().periods);
        const allocations = [...(working.allocations ?? [])];
        const idx = allocations.findIndex(a => a.categoryId === categoryId);
        if (idx >= 0) {
          allocations[idx] = { categoryId, amount };
        } else {
          allocations.push({ categoryId, amount });
        }
        working.allocations = allocations;
        workingState[month] = working;
      },

      removeAllocation: (month, categoryId) => {
        const working = getOrCreateWorking(month, get().periods);
        working.allocations = (working.allocations ?? []).filter(a => a.categoryId !== categoryId);
        workingState[month] = working;
      },

      savePlan: (month, plan) => {
        const { periods, notifications } = get();
        const now = new Date().toISOString();
        const period: BudgetPeriod = {
          month,
          income: plan.income,
          allocations: plan.allocations.map(allocation => ({ ...allocation })),
          hiddenCategories: [...plan.hiddenCategories],
          createdAt: periods[month]?.createdAt ?? now,
          updatedAt: now,
        };
        commit({ periods: { ...periods, [month]: period }, notifications });
        delete workingState[month];
      },

      savePeriod: (month) => {
        const working = getOrCreateWorking(month, get().periods);
        get().savePlan(month, {
          income: working.income ?? null,
          allocations: working.allocations ?? [],
          hiddenCategories: working.hiddenCategories ?? [],
        });
      },

      deletePeriod: (month) => {
        const periods = { ...get().periods };
        delete periods[month];
        commit({ periods, notifications: get().notifications });
        delete workingState[month];
      },

      clearAll: () => {
        commit({
          periods: {},
          notifications: { dismissedNoBudget: null, dismissedEOM: null },
        });
        // Wipe every persisted period and notification, plus the in-memory
        // working-state drafts (workingState is module-level, not in the store,
        // so it has to be cleared explicitly or unsaved drafts would survive).
        for (const month of Object.keys(workingState)) {
          delete workingState[month];
        }
      },

      addCategory: (month, categoryId) => {
        const working = getOrCreateWorking(month, get().periods);
        working.hiddenCategories = (working.hiddenCategories ?? []).filter(id => id !== categoryId);
        workingState[month] = working;
      },

      hideCategory: (month, categoryId) => {
        const working = getOrCreateWorking(month, get().periods);
        const hidden = working.hiddenCategories ?? [];
        if (!hidden.includes(categoryId)) {
          working.hiddenCategories = [...hidden, categoryId];
        }
        workingState[month] = working;
      },

      autoDistribute: (month, projectedSpending, currency) => {
        const working = getOrCreateWorking(month, get().periods);
        const income = working.income ?? 0;
        const entries = Object.entries(projectedSpending);
        if (entries.some(([, value]) => !Number.isFinite(value) || value < 0)) {
          throw new BudgetAmountError('Projected spending must be finite and non-negative.');
        }
        const weights = entries.filter(([, value]) => value > 0);
        if (!weights.length || income === 0) return;
        // Retained API has no current UI callers; it must not keep a second,
        // independently rounded allocation path beside Budget-page Auto-fill.
        const shares = splitBudgetUnits(wholeBudgetAmount(income, currency), weights);
        const allocations: BudgetAllocation[] = entries.map(([categoryId]) => ({
          categoryId, amount: shares[categoryId] ?? 0,
        }));

        working.allocations = allocations;
        workingState[month] = working;
      },

      dismissNotification: (type, month) => {
        commit({
          periods: get().periods,
          notifications: {
            ...get().notifications,
            ...(type === 'noBudget'
              ? { dismissedNoBudget: month }
              : { dismissedEOM: month }),
          },
        });
      },

      computeProgress: (month, transactions, currency) => {
        const period = get().periods[month];
        return computeBudgetProgress(period, transactions, month, currency);
      },
      }),
      {
        name: BUDGET_STORAGE_NAME,
        version: BUDGET_STORAGE_VERSION,
      },
    )(rawSet, get, api);
  };

export const useBudgetStore = create<BudgetStore>()(budgetCreator);
