import { Transaction } from '@/models/Transaction';
import { SourceType } from '@/models/SourceType';
import type { TransactionSubType } from '@/models/Transaction';

/**
 * A transaction's metric roles. A transaction carries a SET of these — outflow and spend
 * deliberately overlap. A bank purchase is both (cash left the bank AND consumption); a card
 * purchase is spend only (swiping creates debt, it doesn't move bank cash); an investment or
 * debt payment is outflow only. An empty set means the transaction is excluded from every metric
 * (for example, own-account transfers).
 */
export type MetricRole =
  | 'inflow' // + to Inflow
  | 'outflow' // + to Outflow (cash leaving a bank account)
  | 'spend' // + to Spend (consumption, bank or card)
  | 'investment' // + to Investment (also outflow)
  | 'debtPayment' // + to Debt Payments (also outflow)
  | 'income' // identified bank earnings, a subset of inflow
  | 'spendOffset' // − to Spend (refunds)
  | 'cardCashback' // − to Spend, but not allocated to purchase categories
  | 'borrowingReceived'
  | 'bankCashback'
  | 'cardPayment';

type RoleSet = readonly MetricRole[];

interface SubtypeRoles {
  debit: RoleSet;
  credit: RoleSet;
}

const EMPTY: RoleSet = [];

// Bank — subtype × direction → roles. The `Record<TransactionSubType, …>` shape forces a row for
// every subtype in BOTH tables, so adding a subtype is a compile error here and in CC_ROLES — no
// silent fallthrough to a default (the bug this module used to have via `?? ''` + a trailing else).
//
// Outflow and spend overlap by design: a bank purchase is both. Investments and debt payments
// carry the 'outflow' role too (cash left the bank), so Outflow already contains them and NCF =
// Inflow − Outflow subtracts them exactly once. Bank refunds and cashback are receipts, not
// reductions of cash paid out. Only refunds also reduce spending; neither is identified income.
const BANK_ROLES: Record<TransactionSubType, SubtypeRoles> = {
  purchase: { debit: ['outflow', 'spend'], credit: EMPTY },
  bank_charge: { debit: ['outflow', 'spend'], credit: EMPTY },
  charge: { debit: ['outflow', 'spend'], credit: EMPTY },
  refund: { debit: EMPTY, credit: ['inflow', 'spendOffset'] },
  income: { debit: EMPTY, credit: ['inflow'] },
  interest: { debit: ['outflow', 'spend'], credit: ['inflow'] },
  rewards: { debit: EMPTY, credit: ['inflow'] },
  withdrawal: { debit: ['outflow', 'spend'], credit: EMPTY },
  debt: { debit: ['outflow', 'debtPayment'], credit: ['inflow'] },
  // A credit here is an investment maturing / a redemption — cash returning to the bank. It must
  // count as inflow so net cash flow is honest (without it, a ₹55k FD maturity would look like a
  // ₹0 cash event and the earlier ₹50k invest would read as a permanent loss). It is NOT tagged
  // 'investment', so the Investments card stays "money put into assets" (gross debits).
  investment: { debit: ['outflow', 'investment'], credit: ['inflow'] },
  self_transfer: { debit: EMPTY, credit: EMPTY },
  adjustment: { debit: ['outflow'], credit: ['inflow'] },
};

// Card transactions never move bank cash, including receipts misclassified as income and
// investment entries. Cashback reduces card spending, not bank flow or category purchases.
// Payments and adjustments remain card activity, not spending.
const CC_ROLES: Record<TransactionSubType, SubtypeRoles> = {
  purchase: { debit: ['spend'], credit: EMPTY },
  bank_charge: { debit: ['spend'], credit: EMPTY },
  charge: { debit: ['spend'], credit: EMPTY },
  refund: { debit: EMPTY, credit: ['spendOffset'] },
  income: { debit: EMPTY, credit: EMPTY },
  interest: { debit: ['spend'], credit: EMPTY },
  rewards: { debit: EMPTY, credit: ['cardCashback'] },
  withdrawal: { debit: ['spend'], credit: EMPTY }, // cash advance
  debt: { debit: EMPTY, credit: EMPTY }, // "payment received"
  investment: { debit: EMPTY, credit: EMPTY },
  self_transfer: { debit: EMPTY, credit: EMPTY },
  adjustment: { debit: EMPTY, credit: EMPTY },
};

/**
 * A transaction's metric roles, derived from source, direction, subtype and category.
 * Category distinguishes identified earnings from whole investment receipts. A missing subtype → empty (an unclassified row is
 * safely excluded from metrics). Missing or unknown source is not assumed to be a bank.
 * A present but non-canonical subtype cannot occur for committed
 * rows (normalizeSubType rejects those at load); the Record lookup returns undefined for one, which
 * is a contract violation we throw on rather than silently mis-role.
 */
export function rolesOf(t: Transaction): readonly MetricRole[] {
  // A malformed type cannot establish which side of the ledger to count.
  if (!t.isDebit && !t.isCredit) return EMPTY;
  const sub = t.transactionSubType;
  // An unresolved older bank movement establishes direction, not its purpose
  // or own-account ownership. Credits are receipts, not earnings; debits are
  // cash paid out, not automatically consumption, debt or investments.
  if (!sub && t.legacyClassification?.unresolved && t.sourceType === SourceType.Bank) {
    if (t.isCredit) return ['inflow'];
    if (t.isDebit) return ['outflow'];
  }
  if (!sub) return EMPTY;
  if (t.sourceType !== SourceType.Bank && t.sourceType !== SourceType.CreditCard) return EMPTY;
  const table = t.sourceType === SourceType.CreditCard ? CC_ROLES : BANK_ROLES;
  const row = table[sub];
  if (!row) {
    throw new Error(`Unknown transaction subtype "${sub}" — not in the role table (id=${t.id})`);
  }
  const roles = t.isDebit ? row.debit : row.credit;
  const category = t.category?.id;
  if (t.isCredit && t.sourceType === SourceType.Bank) {
    if (sub === 'debt' && category === 'loans') return [...roles, 'borrowingReceived'];
    if (sub === 'rewards' && category === 'cashback') return [...roles, 'bankCashback'];
  }
  if (t.isCredit && t.sourceType === SourceType.CreditCard && sub === 'debt' && category === 'cc_bill_payment') {
    return [...roles, 'cardPayment'];
  }
  if (t.sourceType === SourceType.Bank && t.isCredit && (
    (sub === 'income' && category === 'income') ||
    (sub === 'interest' && category === 'interest') ||
    (sub === 'investment' && category === 'dividends')
  )) {
    return [...roles, 'income'];
  }
  return roles;
}

/** Predicate form for consumers that need a per-row yes/no (filters, anomaly, display, budget). */
export function hasRole(t: Transaction, role: MetricRole): boolean {
  return rolesOf(t).includes(role);
}

export interface SpendingContribution {
  grossSpend: number;
  spendRefunds: number;
  cardCashback: number;
}

export interface ReceiptContribution {
  borrowingReceived: number;
  bankCashback: number;
}

/** Context for analytics, not extra income or additional spending deductions. */
export function receiptContributionOf(t: Transaction): ReceiptContribution {
  const amount = Math.abs(t.amount);
  const roles = rolesOf(t);
  return {
    borrowingReceived: roles.includes('borrowingReceived') ? amount : 0,
    bankCashback: roles.includes('bankCashback') ? amount : 0,
  };
}

/** Shared spending amounts; no merchant matching or inference from descriptions. */
export function spendingContributionOf(t: Transaction): SpendingContribution {
  return spendingFromRoles(rolesOf(t), Math.abs(t.amount));
}

/** Reuse the same classification when a calculation also needs bank flow. */
export function spendingFromRoles(roles: RoleSet, amount: number): SpendingContribution {
  return {
    grossSpend: roles.includes('spend') ? amount : 0,
    spendRefunds: roles.includes('spendOffset') ? amount : 0,
    cardCashback: roles.includes('cardCashback') ? amount : 0,
  };
}

/** Excluded from bank flow/spending; descriptive receipt/activity roles do not change row styling. */
export function isExcludedRole(t: Transaction): boolean {
  return !rolesOf(t).some(role => role !== 'cardPayment' && role !== 'bankCashback' && role !== 'borrowingReceived');
}
