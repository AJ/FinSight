// Transaction sub-types — the authoritative classifier (spec §4, 12 values).
// bank_charge (was `fee`) = bank/issuer charges; self_transfer (was `transfer`)
// = money between the user's own accounts; income = salary/general earnings.
export const TRANSACTION_SUB_TYPES = [
  'purchase', 'bank_charge', 'charge', 'refund', 'income',
  'interest', 'rewards', 'withdrawal', 'debt',
  'investment', 'self_transfer', 'adjustment',
] as const;

export type TransactionSubType = typeof TRANSACTION_SUB_TYPES[number];

// SubTypes valid for each direction (spec §3.1 / §4 table).
export const DEBIT_SUB_TYPES: readonly TransactionSubType[] = [
  'purchase', 'bank_charge', 'charge', 'withdrawal', 'interest',
  'investment', 'debt', 'self_transfer', 'adjustment',
];

export const CREDIT_SUB_TYPES: readonly TransactionSubType[] = [
  'interest', 'rewards', 'refund', 'income',
  'debt', 'investment', 'self_transfer', 'adjustment',
];

// Normalize legacy/extracted subtype names to the canonical set (spec §4).
const EXTRACTED_SUBTYPE_MAP: Record<string, TransactionSubType> = {
  payment: 'debt',
  bill_payment: 'debt',
  debt_payment: 'debt',
  transfer: 'self_transfer',
  transfer_in: 'self_transfer',
  transfer_out: 'self_transfer',
  fee: 'bank_charge',
  cashback: 'rewards',
  reversal: 'refund',
  reimbursement: 'refund',
};

// Canonical subtype set — used to reject non-canonical strings (e.g. an LLM-emitted
// "emi") before they reach the routing role table, which throws on unknown subtypes.
const CANONICAL_SUB_TYPES: ReadonlySet<string> = new Set(TRANSACTION_SUB_TYPES);

function isCanonicalSubType(value: string): value is TransactionSubType {
  return CANONICAL_SUB_TYPES.has(value);
}

// Map a raw extracted/persisted subtype to a canonical one. Known LLM variants are
// translated via EXTRACTED_SUBTYPE_MAP; canonical values pass through unchanged;
// anything else returns undefined. Deposit requires saved source/category context
// and is handled by the restoration resolver, never assumed to be Self transfer.
// Callers distinguish an unresolved saved purpose from a working-copy fallback.
export function normalizeTransactionSubType(raw: string | undefined): TransactionSubType | undefined {
  if (!raw) return undefined;
  const mapped = EXTRACTED_SUBTYPE_MAP[raw] ?? raw;
  return isCanonicalSubType(mapped) ? mapped : undefined;
}


/** Stored spelling and review state retained through legacy conversion. */
export interface LegacyClassificationEvidence {
  readonly subtype?: string;
  readonly category?: string;
  readonly unresolved: boolean;
}
