import { monetaryMark, type CurrencyMark } from './currencyDetector';

export type MonetaryCellResult =
  | { kind: 'missing' }
  | { kind: 'value'; value: number; currency?: CurrencyMark }
  | { kind: 'invalid'; reason: string };

/** Numeric-only JSON fields use this guard, not text coercion. */
export function isFiniteMonetaryNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

const invalid = (reason: string): MonetaryCellResult => ({ kind: 'invalid', reason });

/** Interpret only an isolated complete monetary cell, never a transaction line. */
export function parseMonetaryCell(raw: unknown): MonetaryCellResult {
  if (raw == null) return { kind: 'missing' };
  if (typeof raw === 'number') {
    return isFiniteMonetaryNumber(raw) ? { kind: 'value', value: raw } : invalid('amount must be finite');
  }
  if (typeof raw !== 'string') return invalid('expected a number or monetary text');
  let text = raw.trim();
  if (text === '' || text === '-' || text === '--' || /^null$/i.test(text)) return { kind: 'missing' };

  // Signs may surround a currency token, but only one sign and one token are allowed.
  let negative = false;
  let signSeen = false;
  let currency: CurrencyMark | undefined;
  for (let part = 0; part < 3; part++) {
    if (!signSeen && text.startsWith('(') && text.endsWith(')')) {
      negative = true;
      signSeen = true;
      text = text.slice(1, -1).trim();
    } else if (!signSeen && /^[+-]/.test(text)) {
      negative = text[0] === '-';
      signSeen = true;
      text = text.slice(1).trim();
    } else {
      if (currency) break;
      currency = monetaryMark(text);
      if (!currency) break;
      text = (text.startsWith(currency.text)
        ? text.slice(currency.text.length) : text.slice(0, -currency.text.length)).trim();
    }
  }

  let normalized: string;
  if (/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(text)) {
    normalized = text;
  } else if (/^\d+,\d{1,2}$/.test(text)) {
    normalized = text.replace(',', '.');
  } else if (/^\d{1,3}(?:\.\d{3})+,\d{1,2}$/.test(text)) {
    normalized = text.replace(/\./g, '').replace(',', '.');
  } else if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(text)
    || /^\d{1,2}(?:,\d{2})+,\d{3}(?:\.\d+)?$/.test(text)) {
    normalized = text.replace(/,/g, '');
  } else {
    return invalid('unsupported or malformed monetary format');
  }
  const value = Number(normalized) * (negative ? -1 : 1);
  return isFiniteMonetaryNumber(value)
    ? { kind: 'value', value, ...(currency && { currency }) }
    : invalid('amount must be finite');
}
