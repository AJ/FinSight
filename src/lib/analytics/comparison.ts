/** Absolute baseline preserves movement direction when previous net spending is negative. */
export function computeChangePercent(current: number, previous: number): number | null {
  return previous !== 0 ? ((current - previous) / Math.abs(previous)) * 100 : null;
}
