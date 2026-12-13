export interface AmountCoverage {
  value: number | null;
  knownCount: number;
  totalCount: number;
  missingIds: string[];
}

export function isKnownAmount(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** An empty sum is zero; a sum of entirely unknown observations is not. */
export function sumKnownAmounts(rows: { id: string; amount: number | null | undefined }[]): AmountCoverage {
  let total = 0;
  let knownCount = 0;
  const missingIds: string[] = [];
  for (const row of rows) {
    if (isKnownAmount(row.amount)) { total += row.amount; knownCount++; }
    else missingIds.push(row.id);
  }
  return { value: rows.length && !knownCount ? null : total, knownCount,
    totalCount: rows.length, missingIds };
}
