/** ISO currency precision supplied by the runtime's currency metadata. */
export function currencyDecimalPlaces(code: string): number {
  return new Intl.NumberFormat('en', { style: 'currency', currency: code })
    .resolvedOptions().maximumFractionDigits ?? 2;
}

/** Plain decimal amounts for machine-readable text, with the same currency precision as the UI. */
export function createCurrencyDecimalFormatter(code: string): (amount: number) => string {
  const digits = currencyDecimalPlaces(code);
  return new Intl.NumberFormat('en-US', {
    useGrouping: false,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format;
}

// Cache only currency metadata. Round each signed entry before adding it so
// refunds cancel at the billed precision, independent of transaction order.
const scales = new Map<string, number>();
export function currencyScale(code: string) {
  let scale = scales.get(code);
  if (scale === undefined) {
    scale = 10 ** currencyDecimalPlaces(code);
    scales.set(code, scale);
  }
  return scale;
}

export function minorUnits(value: number, scale: number) {
  return Math.sign(value) * Math.round(Math.abs(value) * scale);
}

export function sumCurrency<T>(rows: readonly T[], code: string, amount: (row: T) => number) {
  const scale = currencyScale(code);
  return rows.reduce((total, row) => total + minorUnits(amount(row), scale), 0) / scale;
}
