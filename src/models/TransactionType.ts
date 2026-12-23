import { debugWarn } from '@/lib/utils/debug';
/**
 * Direction of money flow from the account perspective.
 * - Credit: Money coming into the account (deposits, refunds, payments received)
 * - Debit: Money going out of the account (purchases, withdrawals, fees)
 */
export enum TransactionType {
  Credit = "credit",
  Debit = "debit",
}

/**
 * Normalize a transaction type value to standard format.
 *
 * Accepts: "credit", "debit", "income", "expense" (case-insensitive)
 * Rejects: null, undefined, invalid strings, numbers, objects
 *
 * @param raw - The raw type value to normalize
 * @param options - Legacy aliases are enabled by default; extraction disables them
 * to accept only debit/credit and return validation feedback without console warnings.
 * @returns Normalized type or null if invalid
 *
 * @example
 * normalizeTransactionType("income")    // TransactionType.Credit
 * normalizeTransactionType("EXPENSE")  // TransactionType.Debit
 * normalizeTransactionType("invalid")  // null
 * normalizeTransactionType(null)       // null
 */
export function normalizeTransactionType(
  raw: unknown,
  options: { allowLegacyAliases?: boolean } = {},
): TransactionType | null {
  if (typeof raw !== 'string') {
    return null;
  }

  const value = raw.toLowerCase().trim();
  const allowLegacyAliases = options.allowLegacyAliases !== false;

  if (value === 'credit' || allowLegacyAliases && value === 'income') {
    return TransactionType.Credit;
  }

  if (value === 'debit' || allowLegacyAliases && value === 'expense') {
    return TransactionType.Debit;
  }

  // Extraction returns structured validation errors instead of logging raw model fields.
  if (allowLegacyAliases) debugWarn({ file: 'models/TransactionType.ts', method: 'normalizeTransactionType', sensitive: true }, `[TransactionType] Invalid type: "${raw}"`);
  return null;
}
