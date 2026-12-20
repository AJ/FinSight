import type { Transaction } from '@/types';
import { buildMerchantKey } from '@/lib/categorization/merchantRules';
import { getCategoryById } from '@/lib/categorization/categories';

export type GroupingDimension = 'category' | 'merchant' | 'country';

export interface GroupedSpending {
  key: string;
  label: string;
  amount: number;
  percentage: number | null;
  transactionCount: number;
  color?: string;
}

// Color palette for charts
const CHART_COLORS = [
  "#3b82f6", // blue
  "#10b981", // green
  "#f59e0b", // amber
  "#ef4444", // red
  "#8b5cf6", // purple
  "#ec4899", // pink
  "#06b6d4", // cyan
  "#84cc16", // lime
  "#f97316", // orange
  "#6366f1", // indigo
];

/** Stable across periods, sorting and changes in the other visible groups. */
export function getSpendingGroupColor(key: string): string {
  let hash = 0;
  for (const character of key) hash = (Math.imul(hash, 31) + character.codePointAt(0)!) >>> 0;
  return CHART_COLORS[hash % CHART_COLORS.length];
}

export function spendingGroup(row: Transaction, dimension: GroupingDimension) {
  if (dimension === 'merchant') {
    const label = (row.merchant?.trim() || row.description?.trim() || 'Unknown').replace(/\s+/g, ' ');
    const key = JSON.stringify(['merchant', buildMerchantKey(label)]);
    return { key, label, color: getSpendingGroupColor(`merchant:${key}`) };
  }
  if (dimension === 'country') {
    const key = row.isInternational ? 'International' : 'Domestic';
    return { key, label: key, color: getSpendingGroupColor(`country:${key}`) };
  }
  const key = row.category?.id || 'uncategorized';
  const category = getCategoryById(key);
  return { key, label: category?.name ?? (key === 'uncategorized' ? 'Uncategorized' : 'Unknown'),
    color: category?.color ?? '#6b7280' };
}
