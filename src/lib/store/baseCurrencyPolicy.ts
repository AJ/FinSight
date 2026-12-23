export type BaseCurrencyLock = 'unlocked' | 'imported_data' | 'saved_budgets' | 'storage_unavailable';

export const BASE_CURRENCY_LOCK_MESSAGE =
  'Base currency cannot be changed while imported statements or a pending review exist. Changing it would mix currencies without converting existing amounts.';
export const BUDGET_CURRENCY_LOCK_MESSAGE =
  'Base currency cannot be changed while saved budgets exist. Their amounts would keep the same numbers under a different currency. Clear saved budgets before changing currency.';

/** Read saved data without importing stores that depend on settings during hydration. */
export function getBaseCurrencyLock(): BaseCurrencyLock {
  if (typeof localStorage === 'undefined' || typeof sessionStorage === 'undefined') {
    return 'storage_unavailable';
  }
  try {
    // Even an unreadable pending session is not evidence that the app is empty.
    if (sessionStorage.getItem('review-session-v1') !== null) return 'imported_data';
    for (const [key, fields] of [
      ['transaction-storage', ['transactions', 'bankSummaries']],
      ['credit-card-storage', ['statements']],
    ] as const) {
      const stored = localStorage.getItem(key);
      if (stored === null) continue;
      const state = JSON.parse(stored)?.state;
      if (!state || typeof state !== 'object' || Array.isArray(state)) return 'storage_unavailable';
      if (!fields.some(field => Array.isArray(state[field]))) return 'storage_unavailable';
      for (const field of fields) {
        const rows = state[field];
        if (rows === undefined) continue;
        if (!Array.isArray(rows)) return 'storage_unavailable';
        if (rows.length > 0) return 'imported_data';
      }
    }
    const storedBudgets = localStorage.getItem('budget-storage');
    if (storedBudgets !== null) {
      const periods = JSON.parse(storedBudgets)?.state?.periods;
      if (!periods || typeof periods !== 'object' || Array.isArray(periods)) return 'storage_unavailable';
      if (Object.keys(periods).length > 0) return 'saved_budgets';
    }
    return 'unlocked';
  } catch {
    // Storage errors must not permit a change whose financial effect we cannot establish.
    return 'storage_unavailable';
  }
}
