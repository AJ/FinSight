import { Category } from '@/models/Category';
import { DEBIT_SUB_TYPES, CREDIT_SUB_TYPES, type TransactionSubType } from '@/models/TransactionSubType';
import { TransactionType } from '@/models/TransactionType';
import { SourceType } from '@/models/SourceType';

/**
 * The classification model (spec §3.2, §5, §5.1). Two authorities live here:
 *
 *  1. SUBTYPE_CATEGORIES — the M:N subtype→category map. Static, system-defined
 *     (categories are not user-created). Drives the review-UI dropdown cascade
 *     and the invalid_subtype_category review reason.
 *  2. Metric roles — the per-transaction role SET derived from subtype +
 *     direction. Lives in lib/analytics/routing.ts (rolesOf/hasRole) and is the
 *     sole authority for every metric.
 *
 * `refund` lists the union of the purchase/bank_charge/charge categories — a
 * refund keeps the category of what was refunded (the deciding M:N case).
 */
const PURCHASE_CATEGORY_IDS = [
  'groceries', 'dining', 'transportation', 'utilities', 'housing',
  'healthcare', 'entertainment', 'shopping', 'bills', 'insurance',
  'education', 'travel', 'other',
];

const SUBTYPE_CATEGORY_IDS: Record<Exclude<TransactionSubType, 'refund'>, readonly string[]> = {
  purchase: PURCHASE_CATEGORY_IDS,
  bank_charge: ['fees'],
  charge: ['fees', 'taxes'],
  income: ['income'],
  interest: ['interest'],
  rewards: ['cashback'],
  withdrawal: ['cash_withdrawal'],
  debt: ['cc_bill_payment', 'loans'],
  investment: ['investment', 'loans'],
  self_transfer: ['transfer'],
  adjustment: ['adjustment'],
};

/** Categories permitted for the recorded source, direction and subtype. */
export function categoriesFor(subType: TransactionSubType, direction: TransactionType, source: SourceType | undefined): Category[] {
  if (source !== SourceType.Bank && source !== SourceType.CreditCard) return [];
  const validSubtypes = direction === TransactionType.Debit
    ? DEBIT_SUB_TYPES
    : direction === TransactionType.Credit ? CREDIT_SUB_TYPES : [];
  if (!validSubtypes.includes(subType)) return [];
  if (subType === 'income' && source === SourceType.CreditCard) return [];
  const ids =
    subType === 'refund'
      ? [
          ...SUBTYPE_CATEGORY_IDS.purchase,
          ...SUBTYPE_CATEGORY_IDS.bank_charge,
          ...SUBTYPE_CATEGORY_IDS.charge,
        ]
      : subType === 'investment' && direction === TransactionType.Credit
        ? [...SUBTYPE_CATEGORY_IDS.investment, 'dividends']
        : SUBTYPE_CATEGORY_IDS[subType as Exclude<TransactionSubType, 'refund'>];
  // Dedup: 'fees' is listed under both bank_charge and charge, so the refund
  // union would otherwise resolve it twice (and list it twice in the review
  // dropdown). The scalar branches have no internal duplicates.
  return [...new Set(ids)]
    .filter(id => id !== 'cc_bill_payment' ||
      (source === SourceType.Bank && direction === TransactionType.Debit) ||
      (source === SourceType.CreditCard && direction === TransactionType.Credit))
    .map((id) => Category.fromId(id))
    .filter((c): c is Category => Boolean(c));
}

/** Whether a source/direction/subtype/category combination is permitted. */
export function isValidCombo(subType: TransactionSubType, categoryId: string, direction: TransactionType, source: SourceType | undefined): boolean {
  return categoriesFor(subType, direction, source).some((c) => c.id === categoryId);
}

export interface InferredSubtype {
  transactionSubType: TransactionSubType;
}

/** Direction-default routing placeholder for a row without a confirmed subtype. */
export function defaultSubtype(direction: TransactionType): InferredSubtype {
  return {
    transactionSubType: direction === TransactionType.Debit ? 'purchase' : 'income',
  };
}
