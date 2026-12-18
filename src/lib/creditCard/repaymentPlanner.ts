import { addMonths, startOfDay } from 'date-fns';
import type { CreditCardStatement, PaymentStrategy, PayoffResult } from '@/types/creditCard';
import { mostRecentPerCard, outstandingOf } from '@/lib/analytics';
import { getAPRForIssuer } from './constants';
import { calculateFixedPayoff, monthlyInterestForApr, repaymentUnits } from './interestCalculator';
import { cardStatementKey, hasMalformedCardIdentity, identityText } from '@/lib/statements/identity';

/** A current card bill. Unknown amounts block the estimate across all cards. */
export interface CardForStrategy {
  identityKey?: string;
  identityUnavailable?: boolean;
  issuer: string;
  lastFour: string;
  balance: number | null;
  minimumDue: number | null;
  apr: number;
  aprAssumed?: boolean;
}

const MAX_MONTHS = 600;
type ReadyCard = CardForStrategy & { balance: number; minimumDue: number };
type UnitCard = {
  card: ReadyCard; balance: number; minimum: number; lumpSum: number; firstMonthly: number;
  monthlyInterest: ReturnType<typeof monthlyInterestForApr>;
};
export interface RepaymentAllocation {
  identityKey?: string;
  issuer: string; lastFour: string; balance: number; minimumDue: number;
  apr: number; aprAssumed: boolean; lumpSum: number; firstMonthly: number;
}
type FailureStatus = 'invalid_input' | 'missing_inputs' | 'insufficient_funds' | 'identity_unavailable' | 'unsupported_precision';
type PlanFailure = { [Status in FailureStatus]: {
  status: Status;
  minimumTotal: number | null; shortfall: number | null; missingCards: string[];
} }[FailureStatus];
export type RepaymentPlan = PlanFailure | {
  status: 'ready'; minimumTotal: number; shortfall: 0; missingCards: string[];
  result: PayoffResult; baseline: PayoffResult; allocations: RepaymentAllocation[];
  unusedLumpSum: number; firstMonthUnused: number; payoffDate: Date | null;
  baselineDate: Date | null; interestSaved: number | null; monthsSaved: number | null;
};

/** Uses the same recorded outstanding and latest-card ownership rules as analytics. */
export function repaymentCardsFromStatements(statements: CreditCardStatement[], asOf = new Date()): CardForStrategy[] {
  return mostRecentPerCard(statements, asOf).flatMap(statement => {
    const balance = outstandingOf(statement);
    if (balance === 0) return [];
    const apr = getAPRForIssuer(statement.cardIssuer, statement.apr);
    return [{ identityKey: cardStatementKey(statement), identityUnavailable: hasMalformedCardIdentity(statement),
      issuer: identityText(statement.cardIssuer), lastFour: identityText(statement.cardLastFour), balance,
      minimumDue: statement.minimumDue, apr, aprAssumed: statement.apr !== apr }];
  });
}

function failure(status: Exclude<PayoffResult['status'], 'paid_off'>): PayoffResult {
  return { status, months: null, totalInterest: null, totalPaid: null };
}
function priority(cards: UnitCard[], strategy: PaymentStrategy): UnitCard[] {
  return [...cards].sort((a, b) => (strategy === 'avalanche'
    ? b.card.apr - a.card.apr || a.balance - b.balance
    : a.balance - b.balance || b.card.apr - a.card.apr)
    || a.card.issuer.localeCompare(b.card.issuer) || a.card.lastFour.localeCompare(b.card.lastFour));
}

/** Extra allocations are capped, deterministic, and leave surplus money unused. */
function allocateExtra(cards: UnitCard[], units: number, strategy: PaymentStrategy,
  record: 'lumpSum' | 'firstMonthly' | null): number {
  for (const state of priority(cards.filter(card => card.balance > 0), strategy)) {
    const paid = Math.min(units, state.balance);
    state.balance -= paid;
    if (record) state[record] += paid;
    units -= paid;
    if (units === 0) break;
  }
  return units;
}

function simulate(cards: UnitCard[], budget: number, strategy: PaymentStrategy,
  scale: number, upfrontPaid: number): { result: PayoffResult; unused: number } {
  let interestTotal = 0;
  let totalPaid = upfrontPaid;
  let firstUnused = budget;
  for (let month = 0; month < MAX_MONTHS; month++) {
    if (cards.every(card => card.balance === 0)) return {
      result: { status: 'paid_off', months: month, totalInterest: interestTotal / scale, totalPaid: totalPaid / scale }, unused: firstUnused,
    };
    const previous = cards.map(card => card.balance);
    for (const state of cards) {
      const interest = state.monthlyInterest(state.balance);
      state.balance += interest;
      interestTotal += interest;
      if (![state.balance, interestTotal].every(Number.isSafeInteger)) return { result: failure('invalid_input'), unused: firstUnused };
    }
    let remaining = budget;
    // Cover every recorded minimum before funding strategy-priority extra payments.
    for (const state of cards) {
      const paid = Math.min(state.minimum, state.balance);
      state.balance -= paid;
      remaining -= paid;
      if (month === 0) state.firstMonthly = paid;
    }
    if (remaining < 0) return { result: failure('invalid_input'), unused: firstUnused };
    remaining = allocateExtra(cards, remaining, strategy, month === 0 ? 'firstMonthly' : null);
    if (month === 0) firstUnused = remaining;
    totalPaid += budget - remaining;
    if (!Number.isSafeInteger(totalPaid)) return { result: failure('invalid_input'), unused: firstUnused };
    // Do not mistake one growing card for global failure while another is reducing.
    if (cards.every((card, index) => card.balance >= previous[index])) return { result: failure('not_repaying'), unused: firstUnused };
  }
  const cleared = cards.every(card => card.balance === 0);
  return { result: cleared ? { status: 'paid_off', months: MAX_MONTHS, totalInterest: interestTotal / scale, totalPaid: totalPaid / scale }
    : failure('horizon_exceeded'), unused: firstUnused };
}

function baselinePayoff(cards: ReadyCard[], decimals: number): PayoffResult {
  const results = cards.map(card => calculateFixedPayoff(card.balance, card.apr, card.minimumDue, decimals));
  for (const status of ['invalid_input', 'not_repaying', 'horizon_exceeded'] as const) {
    if (results.some(result => result.status === status)) return failure(status);
  }
  const scale = 10 ** decimals;
  let interest = 0, paid = 0, months = 0;
  for (const result of results) {
    if (result.status !== 'paid_off') continue;
    interest += Math.round(result.totalInterest * scale);
    paid += Math.round(result.totalPaid * scale);
    months = Math.max(months, result.months);
  }
  return [interest, paid].every(Number.isSafeInteger)
    ? { status: 'paid_off', months, totalInterest: interest / scale, totalPaid: paid / scale } : failure('invalid_input');
}

function payoffDate(anchor: Date, result: PayoffResult): Date | null {
  if (result.status !== 'paid_off' || !Number.isFinite(anchor.getTime())) return null;
  const date = addMonths(startOfDay(anchor), result.months);
  return Number.isFinite(date.getTime()) ? date : null;
}

/** Recurring shared budget, optional lump sum once now; no persistence or payments. */
export function calculateRepaymentPlan(cards: CardForStrategy[], monthlyBudget: number, lumpSum: number,
  strategy: PaymentStrategy, decimals = 2, anchor = new Date()): RepaymentPlan {
  const invalid = (): RepaymentPlan => ({ status: 'invalid_input', minimumTotal: null, shortfall: null, missingCards: [] });
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 4 || !['avalanche', 'snowball'].includes(strategy) ||
    !Number.isSafeInteger(monthlyBudget) || monthlyBudget <= 0 || !Number.isSafeInteger(lumpSum) || lumpSum < 0) return invalid();
  const scale = 10 ** decimals;
  const budget = monthlyBudget * scale, lump = lumpSum * scale;
  if (![budget, lump].every(Number.isSafeInteger)) return invalid();
  const active = cards.filter(card => card.balance !== 0);
  if (active.some(card => card.identityUnavailable)) return {
    status: 'identity_unavailable', minimumTotal: null, shortfall: null,
    missingCards: active.filter(card => card.identityUnavailable).map(card => card.identityKey ?? card.issuer),
  };
  const missingCards = active.filter(card => card.balance === null || card.minimumDue === null)
    .map(card => `${card.issuer} ****${card.lastFour}`);
  if (missingCards.length) return { status: 'missing_inputs', minimumTotal: null, shortfall: null, missingCards };
  const known: ReadyCard[] = [];
  const states: UnitCard[] = [];
  for (const card of active) {
    if (card.balance === null || card.minimumDue === null || ![card.balance, card.minimumDue, card.apr].every(Number.isFinite) ||
      card.balance < 0 || card.minimumDue < 0 || card.minimumDue > card.balance || card.apr < 0) return invalid();
    const balance = repaymentUnits(card.balance, decimals);
    const minimum = repaymentUnits(card.minimumDue, decimals);
    if (balance === 'unsupported_precision' || minimum === 'unsupported_precision') {
      return { ...invalid(), status: 'unsupported_precision' };
    }
    if (balance === 'invalid_input' || minimum === 'invalid_input') return invalid();
    const recorded = { ...card, balance: card.balance, minimumDue: card.minimumDue };
    known.push(recorded);
    states.push({ card: recorded, balance, minimum, lumpSum: 0, firstMonthly: 0,
      monthlyInterest: monthlyInterestForApr(card.apr) });
  }
  if (!Number.isSafeInteger(states.reduce((sum, card) => sum + card.balance, 0))) return invalid();
  const unusedLumpSum = allocateExtra(states, lump, strategy, 'lumpSum');
  // A partial lump sum does not proportionally reduce a recorded minimum. Cap only
  // at the debt owed in the first monthly cycle, including that cycle's interest.
  const required = states.reduce((sum, card) => sum + Math.min(card.minimum,
    card.balance + card.monthlyInterest(card.balance)), 0);
  if (!Number.isSafeInteger(required)) return invalid();
  if (budget < required) return { status: 'insufficient_funds', minimumTotal: required / scale,
    shortfall: (required - budget) / scale, missingCards: [] };
  const baseline = baselinePayoff(known, decimals);
  const { result, unused } = simulate(states, budget, strategy, scale, lump - unusedLumpSum);
  const complete = result.status === 'paid_off' && baseline.status === 'paid_off';
  return {
    status: 'ready', minimumTotal: required / scale, shortfall: 0, missingCards: [], result, baseline,
    allocations: states.map(state => ({ identityKey: state.card.identityKey, issuer: state.card.issuer, lastFour: state.card.lastFour,
      balance: state.card.balance, minimumDue: state.card.minimumDue, apr: state.card.apr,
      aprAssumed: state.card.aprAssumed ?? false, lumpSum: state.lumpSum / scale, firstMonthly: state.firstMonthly / scale })),
    unusedLumpSum: unusedLumpSum / scale, firstMonthUnused: unused / scale,
    payoffDate: payoffDate(anchor, result), baselineDate: payoffDate(anchor, baseline),
    interestSaved: complete ? (Math.round(baseline.totalInterest * scale) - Math.round(result.totalInterest * scale)) / scale : null,
    monthsSaved: complete ? baseline.months - result.months : null,
  };
}
