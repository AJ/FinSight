import { historyAmount } from '@/lib/budget/historyMoney';

/** Each category has at most three observed months. Keep the two-month
 * midpoint in minor units until division so half a unit is not discarded. */
export function forecastAllBudgetCategories(
  categoryIds: string[], categories: Map<string, Map<string, bigint>>, scale: number,
): Record<string, number> {
  const forecasts: Record<string, number> = {};
  for (const id of categoryIds) {
    const months = categories.get(id);
    if (!months?.size) {
      forecasts[id] = 0;
      continue;
    }
    const values = [...months.values()].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    const middle = Math.floor(values.length / 2);
    forecasts[id] = values.length % 2 === 0
      ? historyAmount(values[middle - 1] + values[middle], 2 * scale)
      : historyAmount(values[middle], scale);
  }
  return forecasts;
}
