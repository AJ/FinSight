import { computeFlowMetrics, computeSpendByCategory, hasRole } from '@/lib/analytics';
import type { Transaction } from '@/models/Transaction';

export interface CategoryLike {
  id?: string;
  name?: string;
  color?: string;
}

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function colorDistance(a: string, b: string): number {
  const [r1, g1, b1] = hexToRgb(a);
  const [r2, g2, b2] = hexToRgb(b);
  return Math.abs(r1 - r2) + Math.abs(g1 - g2) + Math.abs(b1 - b2);
}

export function reorderForContrast<T extends { color: string }>(
  items: T[],
): T[] {
  if (items.length <= 2) return items;
  const remaining = [...items];
  const result: T[] = [remaining.shift()!];

  while (remaining.length > 0) {
    const lastColor = result[result.length - 1].color;
    let bestIdx = 0;
    let bestDist = -1;
    for (let i = 0; i < remaining.length; i++) {
      const dist = colorDistance(lastColor, remaining[i].color);
      if (dist > bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    result.push(remaining.splice(bestIdx, 1)[0]);
  }

  return result;
}

export interface PieChartData {
  labels: string[];
  data: number[];
  colors: string[];
}

export function aggregateSpendByCategory(
  transactions: Transaction[],
): Record<string, number> {
  return buildCategorySpendingSummary(transactions).byCategory;
}

/** Presentation parts derived from central accounting over one shared dated row scope. */
export function buildCategorySpendingSummary(transactions: Transaction[]) {
  // Match the central aggregator's Date/serialized-date boundary, without rewriting stored rows.
  const dated = transactions.map(row => ({ row, date: row.date instanceof Date ? row.date : new Date(row.date) }))
    .filter(entry => Number.isFinite(entry.date.getTime()));
  const valid = dated.map(entry => entry.row);
  if (!valid.length) return { byCategory: {} as Record<string, number>, positiveTotal: 0,
    negativeCategories: [] as { category: string; amount: number }[], categoryDeduction: 0,
    cardCashback: 0, netSpending: 0, hasActivity: false, period: null, excludedDates: transactions.length };
  let first = Infinity;
  let last = -Infinity;
  for (const entry of dated) { first = Math.min(first, entry.date.getTime()); last = Math.max(last, entry.date.getTime()); }
  const period = { start: new Date(first), end: new Date(last) };
  const categories = computeSpendByCategory(valid, period);
  const flow = computeFlowMetrics(valid, period);
  const negativeCategories = categories.filter(category => category.amount < 0);
  return { byCategory: Object.fromEntries(categories.map(category => [category.category, category.amount])),
    positiveTotal: categories.reduce((sum, category) => sum + Math.max(0, category.amount), 0),
    negativeCategories, categoryDeduction: negativeCategories.reduce((sum, category) => sum - category.amount, 0),
    cardCashback: flow.cardCashback, netSpending: flow.spend,
    hasActivity: valid.some(row => hasRole(row, 'spend') || hasRole(row, 'spendOffset') || hasRole(row, 'cardCashback')),
    period, excludedDates: transactions.length - valid.length };
}

export function buildPieChartData(
  byCategory: Record<string, number>,
  categoryLookup: (id: string) => CategoryLike,
  maxSlices: number = 8,
): PieChartData {
  // The pie is composition of positive category totals after refunds, not bank Outflow or net spending.
  // Non-positive categories and unallocated card cashback are reconciled outside its slices.
  const sorted = Object.entries(byCategory)
    .filter(([, amount]) => amount > 1e-9)
    .sort(([, a], [, b]) => b - a);

  // All positive categories form the denominator; the remainder retains every undisplayed category.
  const grandTotal = sorted.reduce((sum, [, amount]) => sum + amount, 0);

  const top = sorted.slice(0, maxSlices);
  const tailTotal = sorted.slice(maxSlices).reduce((sum, [, amount]) => sum + amount, 0);

  // Synthetic id for the long-tail bucket: categories beyond maxSlices, aggregated. It is
  // never a real category, so it cannot collide with the genuine miscellaneous "other"
  // category and cannot be resolved by categoryLookup — display-only aggregation.
  const TAIL_ID = '__other_categories__';
  const TAIL_NAME = 'Other categories';
  const TAIL_COLOR = '#d1d5db';

  const items = top.map(([categoryId, amount]) => ({
    categoryId,
    amount,
    color: categoryLookup(categoryId).color || '#6b7280',
  }));
  if (tailTotal > 0) {
    items.push({ categoryId: TAIL_ID, amount: tailTotal, color: TAIL_COLOR });
  }

  const reordered = reorderForContrast(items);

  const labels: string[] = [];
  const data: number[] = [];
  const colors: string[] = [];

  for (const { categoryId, amount } of reordered) {
    const isTail = categoryId === TAIL_ID;
    const name = isTail ? TAIL_NAME : (categoryLookup(categoryId).name || categoryId);
    const percentage = grandTotal > 0 ? ((amount / grandTotal) * 100).toFixed(1) : '0.0';
    labels.push(`${name} (${percentage}%)`);
    data.push(amount);
  }
  colors.push(...reordered.map((item) => item.color));

  return { labels, data, colors };
}
