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
