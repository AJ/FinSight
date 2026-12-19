const pointsFormatter = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 21 });

export function formatPoints(pts: number | null | undefined): string {
  if (pts == null || !Number.isFinite(pts)) return 'Not available';
  return pointsFormatter.format(pts);
}
