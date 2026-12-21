import { differenceInCalendarDays } from 'date-fns';
import { Transaction } from '@/models/Transaction';
import { SourceType } from '@/models/SourceType';
import type { CreditCardStatement, UtilizationResult } from '@/types/creditCard';
import { isKnownAmount, sumKnownAmounts, type AmountCoverage } from '@/lib/statements/amountCoverage';
import type { BankStatementSummary } from '@/models/BankStatementSummary';
import { rolesOf, spendingContributionOf, spendingFromRoles } from './routing';
import { cardStatementKey, hasMalformedCardIdentity, identityText } from '@/lib/statements/identity';
import { selectBankBalance, selectLatestStatement, statementDateEvidence,
  describeDateEvidence, type StatementDateBasis } from '@/lib/statements/statementDates';

export interface Period {
  start: Date;
  end: Date;
}
type MetricSource = 'all' | 'bank' | 'credit_card';

export interface FlowMetrics {
  inflow: number;
  income: number;
  outflow: number;
  grossSpend: number;
  spendRefunds: number;
  cardCashback: number;
  spend: number;
  investment: number;
  debtPayments: number;
  ncf: number;
}

function validatePeriod(period: Period): void {
  if (!(period.start instanceof Date) || !(period.end instanceof Date) ||
    !Number.isFinite(period.start.getTime()) || !Number.isFinite(period.end.getTime())) {
    throw new Error('Analytics period requires valid start and end dates');
  }
  if (period.start > period.end) {
    throw new Error('Analytics period start must not be after its end');
  }
}

/** A transaction is in scope if its date is within the period and its source matches the filter. */
function inScope(t: Transaction, period: Period, source: MetricSource): boolean {
  const d = t.date instanceof Date ? t.date : new Date(t.date);
  if (isNaN(d.getTime()) || d < period.start || d > period.end) return false;
  if (source === 'all') return true;
  const want = source === 'bank' ? SourceType.Bank : SourceType.CreditCard;
  return t.sourceType === want;
}

/**
 * Every flow metric for a period, in a single pass over role-sets.
 *
 * Why one pass: the old code ran six separate `compute*` functions, each re-bucketing, and NCF
 * subtracted `outflow − investments − debtPayments` as if they were disjoint — but a card purchase
 * sat in `outflow` while the bank payment sat in `debtPayments`, so the same ₹300 was subtracted
 * twice. Under the role model, investments and debt payments carry the 'outflow' role too, so
 * Outflow already contains them and NCF = Inflow − Outflow subtracts each sum of cash exactly once.
 * A card purchase is 'spend' only (not outflow), so paying it from the bank subtracts the payment
 * once, not twice.
 */
export function computeFlowMetrics(
  transactions: Transaction[],
  period: Period,
  source: MetricSource = 'all',
): FlowMetrics {
  validatePeriod(period);
  let inflow = 0;
  let income = 0;
  let outflow = 0;
  let grossSpend = 0;
  let spendRefunds = 0;
  let cardCashback = 0;
  let investment = 0;
  let debtPayments = 0;

  for (const t of transactions) {
    if (!inScope(t, period, source)) continue;
    const roles = rolesOf(t);
    if (roles.length === 0) continue; // excluded (transfers etc.) — contributes nothing
    const abs = Math.abs(t.amount);
    if (roles.includes('inflow')) inflow += abs;
    if (roles.includes('income')) income += abs;
    if (roles.includes('outflow')) outflow += abs;
    const spending = spendingFromRoles(roles, abs);
    grossSpend += spending.grossSpend;
    spendRefunds += spending.spendRefunds;
    cardCashback += spending.cardCashback;
    if (roles.includes('investment')) investment += abs;
    if (roles.includes('debtPayment')) debtPayments += abs;
  }

  const netSpend = grossSpend - spendRefunds - cardCashback;
  const ncf = inflow - outflow;

  return {
    inflow,
    income,
    outflow,
    grossSpend,
    spendRefunds,
    cardCashback,
    spend: netSpend,
    investment,
    debtPayments,
    ncf,
  };
}

/**
 * Spend grouped by category id, net of spendOffset refunds. Drives the spend pie and the budget
 * progress bars. A card purchase and a bank purchase both count here (both are 'spend'); a refund
 * subtracts from its category. General card cashback remains a separate reconciliation amount;
 * it is not assigned to a merchant/category without evidence of that relationship.
 */
export function computeSpendByCategory(
  transactions: Transaction[],
  period: Period,
  source: MetricSource = 'all',
): { category: string; amount: number }[] {
  validatePeriod(period);
  const byCategory = new Map<string, number>();
  for (const t of transactions) {
    if (!inScope(t, period, source)) continue;
    const spending = spendingContributionOf(t);
    const contribution = spending.grossSpend - spending.spendRefunds;
    if (contribution === 0) continue;
    const cat = t.category?.id ?? 'uncategorized';
    byCategory.set(cat, (byCategory.get(cat) ?? 0) + contribution);
  }
  return [...byCategory.entries()]
    .filter(([, amount]) => Math.abs(amount) > 1e-9)
    .map(([category, amount]) => ({ category, amount }))
    .sort((a, b) => b.amount - a.amount);
}

type CardDebitGroup = 'spending' | 'taxes' | 'bankCharges' | 'adjustment' | 'remaining' | 'unclassified';
type CardCreditGroup = 'refund' | 'cashback' | 'billPayment' | 'adjustment' | 'remaining' | 'unclassified';

interface CardActivitySubtotal {
  amount: number;
  count: number;
}

interface CardActivityDetail extends CardActivitySubtotal {
  direction: Transaction['type'];
  group: CardDebitGroup | CardCreditGroup;
  subtype: Transaction['transactionSubType'];
  category: string;
}

interface CardActivity {
  totalDebits: number;
  totalCredits: number;
  netActivity: number;
  count: number;
  /** Included in count, excluded from the debit and credit totals. */
  invalidTypeCount: number;
  /** Spending excludes the separately listed taxes/fees; add these three for gross spending. */
  debits: Record<CardDebitGroup, CardActivitySubtotal>;
  credits: Record<CardCreditGroup, CardActivitySubtotal>;
  breakdown: CardActivityDetail[];
}

function cardDebitGroup(t: Transaction): CardDebitGroup {
  if (!t.transactionSubType || !t.category?.id) return 'unclassified';
  if (t.transactionSubType === 'adjustment') return 'adjustment';
  if (!rolesOf(t).includes('spend')) return 'remaining';
  if (t.transactionSubType === 'charge' && t.category.id === 'taxes') return 'taxes';
  if (t.transactionSubType === 'bank_charge' || (t.transactionSubType === 'charge' && t.category.id === 'fees')) return 'bankCharges';
  return 'spending';
}

function cardCreditGroup(t: Transaction): CardCreditGroup {
  if (!t.transactionSubType || !t.category?.id) return 'unclassified';
  if (t.transactionSubType === 'adjustment') return 'adjustment';
  const roles = rolesOf(t);
  if (roles.includes('cardPayment')) return 'billPayment';
  if (roles.includes('spendOffset')) return 'refund';
  if (roles.includes('cardCashback')) return 'cashback';
  return 'remaining';
}

/** Saved fee classifications only; taxes stay unlinked and statement figures are not added. */
export function computeCardFeeActivity(transactions: Transaction[], period: Period) {
  validatePeriod(period);
  const feeRows: Transaction[] = [];
  const taxRows: Transaction[] = [];
  let debits = 0;
  let credits = 0;
  for (const row of transactions) {
    if (!inScope(row, period, 'credit_card') || (!row.isDebit && !row.isCredit) || row.amount === 0) continue;
    const group = row.isDebit ? cardDebitGroup(row) : cardCreditGroup(row);
    const fee = row.isDebit ? group === 'bankCharges'
      : group === 'refund' && row.category?.id === 'fees';
    const tax = row.isDebit ? group === 'taxes'
      : group === 'refund' && row.category?.id === 'taxes';
    if (tax) taxRows.push(row);
    if (!fee) continue;
    feeRows.push(row);
    if (row.isDebit) debits += Math.abs(row.amount);
    else credits += Math.abs(row.amount);
  }
  return { feeRows, taxRows, debits, credits, net: debits - credits };
}

/** All recorded card activity, not statement outstanding or bank cash flow. Only rows with a known type belong to a debit or credit group. */
export function computeCardActivity(transactions: Transaction[], period: Period): CardActivity {
  validatePeriod(period);
  const subtotal = (): CardActivitySubtotal => ({ amount: 0, count: 0 });
  const debits: CardActivity['debits'] = { spending: subtotal(), taxes: subtotal(), bankCharges: subtotal(),
    adjustment: subtotal(), remaining: subtotal(), unclassified: subtotal() };
  const credits: CardActivity['credits'] = { refund: subtotal(), cashback: subtotal(), billPayment: subtotal(),
    adjustment: subtotal(), remaining: subtotal(), unclassified: subtotal() };
  const details = new Map<string, CardActivityDetail>();
  let totalDebits = 0;
  let totalCredits = 0;
  let count = 0;
  let invalidTypeCount = 0;
  for (const t of transactions) {
    if (!inScope(t, period, 'credit_card')) continue;
    count++;
    if (!t.isDebit && !t.isCredit) {
      invalidTypeCount++;
      continue;
    }
    const amount = Math.abs(t.amount);
    let group: CardDebitGroup | CardCreditGroup;
    let bucket: CardActivitySubtotal;
    if (t.isDebit) {
      group = cardDebitGroup(t);
      bucket = debits[group];
      totalDebits += amount;
    } else {
      group = cardCreditGroup(t);
      bucket = credits[group];
      totalCredits += amount;
    }
    bucket.amount += amount;
    bucket.count++;
    // Diagnostic identity only: never turn a missing category into a saved classification.
    const category = t.category?.id || '__unknown__';
    const key = JSON.stringify([t.type, group, t.transactionSubType ?? null, category]);
    const detail = details.get(key) ?? { direction: t.type, group, subtype: t.transactionSubType,
      category, amount: 0, count: 0 };
    detail.amount += amount;
    detail.count++;
    details.set(key, detail);
  }
  const breakdown = [...details.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, detail]) => detail);
  return { totalDebits, totalCredits, netActivity: totalDebits - totalCredits, count, invalidTypeCount, debits, credits, breakdown };
}

// ─── Stock metrics (point-in-time snapshots, "as of" a date) ────────────────
//
// Flow metrics (above) sum activity over a period. Stock metrics are snapshots at an instant —
// bank balance, card debt, utilization, net position. They never aggregate transactions into the
// past; they project the most recent statement forward to the "as of" date.

export const STALENESS_DAYS = 45;

// A cutoff is an instant. Only the age warnings below compare calendar days.
function selectCardStatements(statements: CreditCardStatement[], asOf?: Date) {
  if (asOf !== undefined && (!(asOf instanceof Date) || !Number.isFinite(asOf.getTime()))) {
    throw new Error('Statement selection requires a valid calculation date');
  }
  const byCard = new Map<string, CreditCardStatement[]>();
  for (const statement of statements) {
    const date = statementDateEvidence(statement).date;
    if (asOf && date && date > asOf) continue;
    const key = cardStatementKey(statement);
    const group = byCard.get(key);
    if (group) group.push(statement);
    else byCard.set(key, [statement]);
  }
  return [...byCard.values()].map(group => selectLatestStatement(group));
}

type CardSelection = ReturnType<typeof selectCardStatements>;

/** Compatibility projection for callers needing only the latest recorded statement per card. */
export function mostRecentPerCard(statements: CreditCardStatement[], asOf?: Date): CreditCardStatement[] {
  return selectCardStatements(statements, asOf).map(selection => selection.statement!);
}

/** Known statement amounts do not establish a safe sum when ownership is unreadable. */
export function cardAmountCoverage(statements: CreditCardStatement[], amountOf: (statement: CreditCardStatement) => number | null | undefined, asOf?: Date): AmountCoverage & { identityUnavailable?: boolean } {
  return selectedAmountCoverage(selectCardStatements(statements, asOf), amountOf);
}

function selectedAmountCoverage(selection: CardSelection, amountOf: (statement: CreditCardStatement) => number | null | undefined): AmountCoverage & { identityUnavailable?: boolean } {
  const selected = selection.map(item => item.statement!);
  const coverage = sumKnownAmounts(selected.map(statement => ({ id: `${identityText(statement.cardIssuer)} ****${identityText(statement.cardLastFour)}`, amount: amountOf(statement) })));
  const identityUnavailable = selected.some(hasMalformedCardIdentity);
  return identityUnavailable ? { ...coverage, value: null, identityUnavailable: true } : coverage;
}

/**
 * Outstanding amount on a single statement — what is still owed against it.
 *
 * Reads the binary `isPaid` flag today (paid → nothing owed; otherwise the full totalDue). Partial
 * payments cannot be represented yet. This is the single swap point for card-account-level manual
 * payments: when that lands (see docs/dashboard-redesign/cc-payment-tracking.md), the body becomes
 * max(0, totalDue − payments-recorded-against-the-card-since-statement-date). Everything upstream
 * (recorded outstanding, utilization, net position) is unchanged by that swap.
 */
export function outstandingOf(s: CreditCardStatement): number | null {
  return s.isPaid ? 0 : isKnownAmount(s.totalDue) ? s.totalDue : null;
}

/**
 * Recorded utilization = Σ outstanding / Σ creditLimit across each latest recorded statement.
 * Age does not erase a recorded ratio. An explicit asOf only bounds statement selection;
 * dates/best-effort ordering are returned for disclosure, not used as an age exclusion.
 * A paid card contributes zero outstanding but retains its valid limit in the denominator.
 */
export function computeUtilization(statements: CreditCardStatement[], asOf?: Date): UtilizationResult {
  let due = 0;
  let limit = 0;
  const perCard: UtilizationResult['perCard'] = new Map();
  const missingIds: string[] = [];
  let eligibleCount = 0;
  let identityUnavailable = false;
  for (const selected of selectCardStatements(statements, asOf)) {
    const s = selected.statement!;
    identityUnavailable ||= hasMalformedCardIdentity(s);
    const owed = outstandingOf(s);
    const valid = owed !== null && isKnownAmount(s.creditLimit) && s.creditLimit > 0;
    const reason = owed === null ? 'Amount due missing' : !isKnownAmount(s.creditLimit)
      ? 'Credit limit missing' : s.creditLimit <= 0 ? 'Credit limit must be greater than zero' : undefined;
    perCard.set(cardStatementKey(s), { issuer: identityText(s.cardIssuer), lastFour: identityText(s.cardLastFour),
      totalDue: owed, creditLimit: s.creditLimit, utilization: valid ? owed / s.creditLimit! : null, reason,
      dateEvidence: selected.evidence, ambiguous: selected.ambiguous });
    if (valid) { due += owed; limit += s.creditLimit!; eligibleCount++; }
    else missingIds.push(`${s.cardIssuer} ****${s.cardLastFour}`);
  }
  return { aggregate: !identityUnavailable && eligibleCount ? due / limit : null,
    totalDue: identityUnavailable ? null : due, totalLimit: identityUnavailable ? null : limit,
    identityUnavailable, perCard, eligibleCount, missingIds };
}

/**
 * Net position "as of" a date, paired with the data behind the net-position widget's warnings:
 * the bank balance, its recorded date, selected card amounts and dates, and yes/no flags for each
 * warning condition (bank balance stale, card statement lagging the bank, no bank data, no card
 * data). The widget reads these and never recomputes.
 *
 * Card dates describe the recorded inputs, not proof of current debt. Older amounts remain
 * included unless marked paid; a date gap warns rather than silently removing a liability.
 */
interface NetPositionBreakdown {
  value: number | undefined;
  bankBalance: number | undefined;
  bankLabel: string;
  cardOutstanding: CardOutstanding[];
  /** Date attached to the selected recorded closing balance. */
  bankReferenceDate: Date | undefined;
  ccUnpaidOutstanding: number | null;
  ccAmountCoverage: AmountCoverage;
  amountWarnings: string[];
  incomplete: boolean;
  hasBankData: boolean;
  hasCCData: boolean;
  bankStale: boolean;
  bankDateBasis: StatementDateBasis;
  dateWarnings: string[];
}

export function analyzeNetPosition(
  bankSummaries: BankStatementSummary[],
  ccStatements: CreditCardStatement[],
  asOf: Date,
  options: { allowUndatedBank?: boolean } = {},
): NetPositionBreakdown {
  const selection = selectCardStatements(ccStatements, asOf);
  // Ownership is not established, so transactions cannot update this recorded balance.
  const selectedBank = selectBankBalance(bankSummaries, asOf, options.allowUndatedBank);
  const closingBalance = selectedBank.statement?.closingBalance;
  const bank = {
    balance: isKnownAmount(closingBalance) ? closingBalance : undefined,
    referenceDate: selectedBank.evidence.date ?? undefined,
    dateBasis: selectedBank.evidence.basis,
    ambiguous: selectedBank.ambiguous,
    missingBalanceCount: selectedBank.missingBalances.length,
  };
  const hasBankData = bank.balance !== undefined;

  const cardOutstanding = selectedOutstanding(selection);
  const bankAccount = identityText(selectedBank.statement?.accountNumber, '');
  const bankName = identityText(selectedBank.statement?.bankName, '');
  const bankLabel = [bankName, bankAccount ? `****${bankAccount.slice(-4)}` : null].filter(Boolean).join(' · ') || 'Identity unavailable';
  const dateWarnings: string[] = [];
  const ccAmountCoverage = selectedAmountCoverage(selection, outstandingOf);
  const amountWarnings: string[] = [];
  if (ccAmountCoverage.identityUnavailable) amountWarnings.push('Combined outstanding and net position unavailable — some saved statements have invalid card identification, so their balances cannot be combined reliably.');
  if (bank.missingBalanceCount) amountWarnings.push(bank.balance === undefined ? 'Closing balance not available.' :
    'Using an older known bank closing balance; a newer or undated summary has no closing balance.');
  if (ccAmountCoverage.missingIds.length) amountWarnings.push(ccAmountCoverage.value === null
    ? 'Card debt not included — amounts due unavailable.' :
    `Incomplete — subtracts known card outstanding only; ${ccAmountCoverage.missingIds.length} card amount(s) due missing.`);
  for (const id of ccAmountCoverage.missingIds) amountWarnings.push(`${id}: amount due not available.`);
  if (hasBankData && !bank.referenceDate) dateWarnings.push('Balance date unknown — recorded bank balance used as best effort.');
  if (hasBankData && bank.dateBasis && bank.dateBasis !== 'closing_balance' && bank.dateBasis !== 'period_end') {
    dateWarnings.push('Bank balance date is approximate; no explicit closing-balance date or period end was available.');
  }
  if (bank.ambiguous) dateWarnings.push('Bank statement ordering is ambiguous — best-effort snapshot used.');
  const hasCCData = cardOutstanding.length > 0;
  let ccUnpaidOutstanding = 0;
  for (const card of cardOutstanding) {
    if (card.dateBasis !== 'statement_date') dateWarnings.push(`${card.cardIssuer} ****${card.cardLastFour}: ${card.dateLabel}.`);
    if (card.ambiguous) dateWarnings.push(`${card.cardIssuer} ****${card.cardLastFour}: statement ordering is ambiguous — best effort.`);
    const owed = card.outstanding;
    if (owed !== null && owed > 0) {
      ccUnpaidOutstanding += owed;
      const d = card.statementDate;
      if (d && bank.referenceDate && differenceInCalendarDays(bank.referenceDate, d) > STALENESS_DAYS) {
        dateWarnings.push(`${card.cardIssuer} ****${card.cardLastFour}: recorded outstanding retained; statement is over ${STALENESS_DAYS} days older than the bank balance.`);
      }
    }
  }

  const bankStale =
    hasBankData &&
    bank.referenceDate !== undefined &&
    differenceInCalendarDays(asOf, bank.referenceDate) > STALENESS_DAYS;
  const ccFactorable = hasBankData && !ccAmountCoverage.identityUnavailable && ccUnpaidOutstanding > 0;
  const ccDebtFactored = ccFactorable ? ccUnpaidOutstanding : 0;

  const value =
    hasBankData && bank.balance !== undefined && !ccAmountCoverage.identityUnavailable ? bank.balance - ccDebtFactored : undefined;

  return {
    value,
    bankBalance: bank.balance,
    bankLabel,
    cardOutstanding,
    bankReferenceDate: bank.referenceDate,
    ccUnpaidOutstanding: ccAmountCoverage.identityUnavailable ? null : ccUnpaidOutstanding,
    ccAmountCoverage,
    amountWarnings,
    incomplete: ccAmountCoverage.identityUnavailable || ccAmountCoverage.missingIds.length > 0 || bank.missingBalanceCount > 0,
    hasBankData,
    hasCCData,
    bankStale,
    bankDateBasis: bank.dateBasis,
    dateWarnings,
  };
}

/** One card's outstanding debt, for the total-debt widget's per-card breakdown. */
interface CardOutstanding {
  identityKey?: string;
  cardIssuer: string;
  cardLastFour: string;
  isPaid: boolean;
  outstanding: number | null;
  statementDate: Date | null;
  dateLabel: string;
  dateBasis: StatementDateBasis;
  ambiguous: boolean;
}

/**
 * Outstanding debt per card (freshest statement per card, isPaid-aware), ungated. Drives the
 * total-debt widget's number and breakdown. Not staleness-gated because every owed bill counts
 * toward recorded debt regardless of age. Net Position uses these same recorded inputs;
 * freshness-qualified metrics remain separate.
 */
export function outstandingByCard(statements: CreditCardStatement[], asOf?: Date): CardOutstanding[] {
  return selectedOutstanding(selectCardStatements(statements, asOf));
}

function selectedOutstanding(selection: CardSelection): CardOutstanding[] {
  return selection.map(({ statement, evidence, ambiguous }) => {
    const card = statement!;
    return {
      identityKey: cardStatementKey(card),
      cardIssuer: identityText(card.cardIssuer),
      cardLastFour: identityText(card.cardLastFour),
      isPaid: card.isPaid,
      outstanding: outstandingOf(card),
      statementDate: evidence.date,
      dateLabel: describeDateEvidence(evidence),
      dateBasis: evidence.basis,
      ambiguous,
    };
  });
}
