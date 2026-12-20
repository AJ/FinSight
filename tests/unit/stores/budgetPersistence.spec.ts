import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useBudgetStore } from '@/lib/store/budgetStore';

const month = '2026-04';

describe('Budget storage commit boundary', () => {
  beforeEach(() => useBudgetStore.getState().clearAll());
  afterEach(() => vi.restoreAllMocks());

  function rejectBudgetWrites() {
    const original = Storage.prototype.setItem;
    return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (this === localStorage && key === 'budget-storage') {
        throw new DOMException('Budget write rejected', 'QuotaExceededError');
      }
      return original.call(this, key, value);
    });
  }

  it('leaves a saved period unchanged and retains its draft when a write fails', () => {
    const store = useBudgetStore.getState();
    store.setIncome(month, 1000);
    store.setAllocation(month, 'groceries', 500);
    store.savePeriod(month);
    const stored = localStorage.getItem('budget-storage');
    store.setIncome(month, 1500);
    const rejection = rejectBudgetWrites();
    expect(() => store.savePeriod(month)).toThrow('Budget write rejected');
    expect(useBudgetStore.getState().getPeriod(month)?.income).toBe(1000);
    expect(localStorage.getItem('budget-storage')).toBe(stored);
    rejection.mockRestore();
    store.savePeriod(month);
    expect(useBudgetStore.getState().getPeriod(month)?.income).toBe(1500);
    expect(JSON.parse(localStorage.getItem('budget-storage')!).state.periods[month].income).toBe(1500);
  });

  it('replaces the entire selected plan after a rejected write without changing other months', () => {
    const store = useBudgetStore.getState();
    store.savePlan('2026-03', { income: 800, allocations: [], hiddenCategories: [] });
    store.savePlan(month, { income: 1000, allocations: [{ categoryId: 'groceries', amount: 500 }], hiddenCategories: ['travel'] });
    store.dismissNotification('eom', month);
    const original = useBudgetStore.getState();
    const stored = localStorage.getItem('budget-storage');
    const rejectedWrite = rejectBudgetWrites();
    expect(() => store.savePlan(month, {
      income: 1200, allocations: [{ categoryId: 'groceries', amount: 800 }], hiddenCategories: ['shopping'],
    })).toThrow('Budget write rejected');
    expect(useBudgetStore.getState().periods).toEqual(original.periods);
    expect(localStorage.getItem('budget-storage')).toBe(stored);
    rejectedWrite.mockRestore();

    const replacement = { income: 500, allocations: [{ categoryId: 'dining', amount: 250 }], hiddenCategories: [] };
    store.savePlan(month, replacement);
    expect(useBudgetStore.getState().periods[month]).toMatchObject({
      ...replacement,
      createdAt: original.periods[month].createdAt,
    });
    expect(useBudgetStore.getState().periods['2026-03']).toEqual(original.periods['2026-03']);
    expect(useBudgetStore.getState().notifications).toEqual(original.notifications);
  });

  it('does not publish a failed deletion, notification dismissal or clear', () => {
    const store = useBudgetStore.getState();
    store.setIncome(month, 1000);
    store.savePeriod(month);
    const stored = localStorage.getItem('budget-storage');
    const rejection = rejectBudgetWrites();
    expect(() => store.deletePeriod(month)).toThrow('Budget write rejected');
    expect(() => store.dismissNotification('noBudget', month)).toThrow('Budget write rejected');
    expect(() => store.clearAll()).toThrow('Budget write rejected');
    expect(useBudgetStore.getState().getPeriod(month)?.income).toBe(1000);
    expect(useBudgetStore.getState().notifications.dismissedNoBudget).toBeNull();
    expect(localStorage.getItem('budget-storage')).toBe(stored);
    rejection.mockRestore();
    store.deletePeriod(month);
    expect(useBudgetStore.getState().getPeriod(month)).toBeNull();
  });
});
