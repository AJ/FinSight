import { decimalParts } from './decimalParts';

const precision = new Map<string, number>();
const decimals = new Map<number, (amount: number) => string>();

/** ISO currency precision supplied by the runtime's currency metadata. */
export function currencyDecimalPlaces(code: string): number {
  const key = code.trim().toUpperCase();
  let digits = precision.get(key);
  if (digits === undefined) {
    digits = new Intl.NumberFormat('en', { style: 'currency', currency: key })
      .resolvedOptions().maximumFractionDigits ?? 2;
    precision.set(key, digits);
  }
  return digits;
}

export function currencyScale(code: string) {
  return 10 ** currencyDecimalPlaces(code);
}

/** Round decimal ties away from zero. Multiplying 1.005 by 100 in binary
 * gives 100.49999999999999, so resolve fractional units in decimal instead. */
export function minorUnits(value: number, scale: number): number {
  if (value === 0) return 0;
  const scaled = value * scale;
  if (Number.isSafeInteger(scaled) || !Number.isFinite(scaled)) return scaled;
  const { coefficient, exponent } = decimalParts(Math.abs(value));
  if (exponent >= 0) return scaled;
  const divisor = BigInt(10) ** BigInt(-exponent);
  const units = Number((coefficient * BigInt(scale) + divisor / BigInt(2)) / divisor);
  return units === 0 ? 0 : Math.sign(value) * units;
}

export function roundedCurrencyAmount(value: number, digits: number) {
  const scale = 10 ** digits;
  const units = minorUnits(value, scale);
  // Avoid losing significant digits when rendering very large saved amounts.
  return Number.isSafeInteger(units) ? units / scale : value;
}

/** Machine-readable amounts always retain the currency's full precision. */
export function createCurrencyDecimalFormatter(code: string): (amount: number) => string {
  const digits = currencyDecimalPlaces(code);
  let format = decimals.get(digits);
  if (!format) {
    const formatter = new Intl.NumberFormat('en-US', {
      useGrouping: false,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
    format = amount => formatter.format(roundedCurrencyAmount(amount, digits));
    decimals.set(digits, format);
  }
  return format;
}

export function sumCurrency<T>(rows: readonly T[], code: string, amount: (row: T) => number) {
  const scale = currencyScale(code);
  return rows.reduce((total, row) => total + minorUnits(amount(row), scale), 0) / scale;
}
