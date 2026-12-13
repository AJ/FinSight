import type { Currency } from '@/types';
import { getCurrencyByCode } from '@/lib/parsers/currencyDetector';
import { isKnownAmount } from '@/lib/statements/amountCoverage';

export type CurrencyResolution =
  | { status: 'resolved'; currency: Currency; basis: 'explicit' | 'base' }
  | { status: 'missing' }
  | { status: 'invalid'; field: 'currency' | 'baseCurrency' };

/** Billed units, currently supplied by transaction.localCurrency; no account record is required. */
export function resolveAccountCurrency(currency: unknown, baseCurrency?: unknown): CurrencyResolution {
  const useBase = currency === null || currency === undefined;
  const supplied = useBase ? baseCurrency : currency;
  if (supplied === null || supplied === undefined) return { status: 'missing' };
  const invalid: CurrencyResolution = { status: 'invalid', field: useBase ? 'baseCurrency' : 'currency' };
  if (typeof supplied !== 'object' || Array.isArray(supplied)) return invalid;
  if (!('code' in supplied) || typeof supplied.code !== 'string') return invalid;
  const resolved = getCurrencyByCode(supplied.code.trim());
  // Display metadata is supplied by the registry. A saved symbol alone cannot establish units.
  return resolved ? { status: 'resolved', currency: resolved, basis: useBase ? 'base' : 'explicit' } : invalid;
}

export interface MonetaryInput {
  readonly id: string;
  readonly amount: number | null | undefined;
  readonly currency?: unknown;
}

export type MonetaryInputIssue =
  | { kind: 'invalid_amount' | 'missing_currency'; id: string }
  | { kind: 'invalid_currency'; id: string; field: 'currency' | 'baseCurrency' }
  | { kind: 'mixed_currencies'; ids: string[]; codes: string[] };

export type MonetaryInputReadiness =
  | { status: 'empty' }
  | { status: 'ready'; currency: Currency; entryCount: number; fallbackIds: string[] }
  | { status: 'blocked'; issues: MonetaryInputIssue[]; codes: string[]; entryCount: number; fallbackIds: string[] };

/**
 * Check the complete contributing set BEFORE aggregation, including zero/invalid amounts.
 * Callers select contributors through central roles, not a truthy numeric contribution.
 * This neither selects financial roles nor computes a subtotal or converts currencies.
 */
export function checkMonetaryInputs(
  entries: readonly MonetaryInput[], baseCurrency?: unknown,
): MonetaryInputReadiness {
  if (!entries.length) return { status: 'empty' };
  const issues: MonetaryInputIssue[] = [];
  const currencies = new Map<string, Currency>();
  const resolvedIds: string[] = [];
  const fallbackIds: string[] = [];
  for (const entry of entries) {
    if (!isKnownAmount(entry.amount)) issues.push({ kind: 'invalid_amount', id: entry.id });
    const resolution = resolveAccountCurrency(entry.currency, baseCurrency);
    if (resolution.status === 'missing') issues.push({ kind: 'missing_currency', id: entry.id });
    else if (resolution.status === 'invalid') issues.push({ kind: 'invalid_currency', id: entry.id, field: resolution.field });
    else {
      currencies.set(resolution.currency.code, resolution.currency);
      resolvedIds.push(entry.id);
      if (resolution.basis === 'base') fallbackIds.push(entry.id);
    }
  }
  const codes = [...currencies.keys()].sort();
  if (codes.length > 1) issues.push({ kind: 'mixed_currencies', ids: resolvedIds, codes: [...codes] });
  if (issues.length) return { status: 'blocked', issues, codes, entryCount: entries.length, fallbackIds };
  return { status: 'ready', currency: currencies.get(codes[0])!, entryCount: entries.length, fallbackIds };
}
