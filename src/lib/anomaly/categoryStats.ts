import type { Transaction } from '@/types';
import { hasRole } from '@/lib/analytics';
import { ANOMALY_CONFIG, type CategoryStats } from './types';

export function billedCurrency(txn: Transaction): string {
  return txn.localCurrency.code.trim().toUpperCase();
}

// Keep the same comparison group for both the calculation and its dismissals.
export function categoryKey(txn: Transaction): string {
  return billedCurrency(txn) + ':' + (txn.category?.id || 'uncategorized');
}

/**
 * Compare spending within a single category and billed currency.
 */
export function calculateCategoryStats(
  transactions: readonly Transaction[]
): Record<string, CategoryStats> {
  const byCategory: Record<string, number[]> = {};

  // Group amounts by category (expenses only for meaningful stats)
  for (const txn of transactions) {
    if (!hasRole(txn, 'spend')) continue;
    const categoryId = categoryKey(txn);
    if (!byCategory[categoryId]) {
      byCategory[categoryId] = [];
    }
    byCategory[categoryId].push(Math.abs(txn.amount));
  }

  // Calculate stats for each category
  const stats: Record<string, CategoryStats> = {};
  for (const [category, amounts] of Object.entries(byCategory)) {
    if (amounts.length < ANOMALY_CONFIG.minTransactionsForStats) continue;

    const mean = amounts.reduce((a, b) => a + b, 0) / amounts.length;
    const variance =
      amounts.reduce((sum, a) => sum + Math.pow(a - mean, 2), 0) / amounts.length;
    const stdDev = Math.sqrt(variance);

    // Skip categories with zero std dev (all same amount)
    if (stdDev === 0) continue;

    stats[category] = { count: amounts.length, mean, stdDev };
  }

  return stats;
}
