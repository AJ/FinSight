import type { Currency } from "@/types";
import { getLocaleForCurrency } from "@/lib/parsers/currencyDetector";
import { currencyDecimalPlaces, roundedCurrencyAmount } from './currencyPrecision';

export { getCurrencyByCode } from "@/lib/parsers/currencyDetector";

// Each currency has a fixed locale. Keep separate whole and fractional displays.
const displays = new Map<string, Intl.NumberFormat>();

function displayAmount(amount: number, code: string, symbol: string, digits: number, validCode: boolean) {
  const places = Number.isInteger(amount) ? 0 : digits;
  const key = `${validCode ? code : 'fallback'}:${places}`;
  let formatter = displays.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(getLocaleForCurrency(code), {
      ...(validCode ? { style: 'currency', currency: code } : {}),
      minimumFractionDigits: places,
      maximumFractionDigits: places,
    });
    displays.set(key, formatter);
  }
  const formatted = formatter.format(Math.abs(amount));
  return validCode ? formatted : symbol + formatted;
}

export function formatCurrency(
  amount: number | null | undefined,
  currency: Currency,
  showSign: boolean | '+' | '-' = true,
): string {
  if (amount == null || !Number.isFinite(amount)) return 'Not available';
  const code = currency.code.trim().toUpperCase();
  // Intl requires a three-letter currency code. Preserve the supplied symbol
  // and two-place fallback for legacy records with an invalid code.
  const validCode = /^[A-Z]{3}$/.test(code);
  const digits = validCode ? currencyDecimalPlaces(code) : 2;
  const rounded = roundedCurrencyAmount(amount, digits);
  const formatted = displayAmount(rounded, code, currency.symbol, digits, validCode);
  if (!showSign || rounded === 0) return formatted;
  if (showSign === '+' || showSign === '-') return showSign + formatted;
  return rounded < 0 ? '-' + formatted : formatted;
}

/** Review supplies a signed amount. Transactions chooses the sign by accounting role. */
export function formatBilledAmount(
  amount: number,
  billedCurrency: Currency,
  baseCurrency: Currency,
  showSign: boolean | '+' | '-' = true,
): string {
  const formatted = formatCurrency(amount, billedCurrency, showSign);
  const code = billedCurrency.code.trim().toUpperCase();
  if (code === baseCurrency.code.trim().toUpperCase() || formatted.includes(code)) {
    return formatted;
  }
  return `${formatted} ${code}`;
}
