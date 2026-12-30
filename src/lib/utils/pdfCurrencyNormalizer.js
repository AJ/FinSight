import { currencyDecimalPlaces } from '@/lib/currencyPrecision';
import { getCurrencyByCode, tabularCurrencyMarks } from '@/lib/parsers/currencyDetector';
import { parseMonetaryCell } from '@/lib/parsers/monetaryCell';

// Decode these sequences before NFKC turns the last character of â‚¹ into
// the digit 1. Once joined to the amount that digit cannot be distinguished.
const misreadSymbols = new Map([
  ['â‚¹', '₹'], ['â‚¬', '€'], ['â‚±', '₱'], ['â‚º', '₺'],
  ['â‚©', '₩'], ['Â£', '£'], ['Â¥', '¥'],
]);

/** @param {string} text */
export function repairCurrencyEncoding(text) {
  return text.replace(/â‚[¹¬±º©]|Â[£¥]/gu, token => misreadSymbols.get(token) ?? token);
}

// These are possible PDF font substitutions, not currency aliases. A bank
// name, number grouping or foreign purchase elsewhere is insufficient proof.
const glyphs = new Map([
  ['INR', 'C'], ['PHP', 'P'], ['THB', 'B'], ['KRW', 'W'],
  ['GBP', '#'], ['JPY', '\\'], ['CNY', '\\'], ['EUR', '¬'],
]);

/** Resolve once per monetary column. Keep ambiguous headings such as Rs. unchanged.
 * @param {string} header
 * @returns {((cell: string) => string) | undefined}
 */
export function amountGlyphRepair(header) {
  const codes = new Set(tabularCurrencyMarks(header).flatMap(mark => mark.codes));
  if (codes.size !== 1) return;
  const [code] = codes;
  const glyph = glyphs.get(code);
  const currency = getCurrencyByCode(code);
  if (!glyph || !currency) return;
  const digits = currencyDecimalPlaces(code);

  return (cell) => {
    // Never move a sign across a delimiter or change the amount's digits.
    const match = /^([+-]?)([^\d\s]) *([+-]?\d[\d.,]*)$/u.exec(cell.trim());
    if (!match || match[2] !== glyph) return cell;
    const [, sign, , amount] = match;
    if (sign && /^[+-]/.test(amount)) return cell;
    const parsed = parseMonetaryCell(sign + amount);
    if (parsed.kind !== 'value') return cell;
    // The shared parser treats a comma followed by three digits as grouping.
    const fraction = /,(\d{1,2})$/.exec(amount) ?? /\.(\d+)$/.exec(amount);
    if (fraction && fraction[1].length > digits) return cell;
    return cell.replace(cell.trim(), sign + currency.symbol + amount);
  };
}
