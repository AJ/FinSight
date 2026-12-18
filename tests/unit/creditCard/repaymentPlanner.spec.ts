import { describe, expect, it } from 'vitest';
import { calculateRepaymentPlan, repaymentCardsFromStatements, type CardForStrategy } from '@/lib/creditCard/repaymentPlanner';
import { paymentStatement } from './paymentFixture';

const anchor = new Date(2026, 9, 22);
const card = (overrides: Partial<CardForStrategy> = {}): CardForStrategy => ({
  issuer: 'Example', lastFour: '1234', balance: 42750, minimumDue: 2140, apr: 0.408, ...overrides,
});
function plan(cards = [card()], monthly = 4280, lump = 5000, strategy: 'avalanche' | 'snowball' = 'avalanche', decimals = 2, date = anchor) {
  const result = calculateRepaymentPlan(cards, monthly, lump, strategy, decimals, date);
  if (result.status !== 'ready') throw new Error(`Expected ready, got ${result.status}`);
  return result;
}

describe('recurring repayment planner', () => {
  it.each(['avalanche', 'snowball'] as const)('reserves both minimums and repeats the budget under %s', strategy => {
    const high = card({ issuer: 'High', balance: 1000, minimumDue: 500, apr: 0.4 });
    const small = card({ issuer: 'Small', lastFour: '5678', balance: 500, minimumDue: 50, apr: 0.1 });
    const cards = [high, small];
    const before = structuredClone(cards);
    expect(calculateRepaymentPlan(cards, 549, 0, strategy)).toMatchObject({
      status: 'insufficient_funds', shortfall: 1, minimumTotal: 550,
    });
    expect(plan(cards, 550, 0, strategy).allocations.map(a => a.firstMonthly)).toEqual([500, 50]);
    const funded = plan(cards, 650, 0, strategy);
    const avalanche = strategy === 'avalanche';
    expect(funded.allocations.map(a => a.firstMonthly)).toEqual(avalanche ? [600, 50] : [500, 150]);
    // Monthly interest on the two remaining balances combined, in paise:
    // Avalanche 3750 + 1822 + 213. Snowball 3750 + 2073 + 215.
    expect(funded.result).toEqual({ status: 'paid_off', months: 3,
      totalInterest: avalanche ? 57.85 : 60.38, totalPaid: avalanche ? 1557.85 : 1560.38 });
    const reversed = plan([small, high], 650, 0, strategy);
    expect(reversed.result).toEqual(funded.result);
    expect(reversed.allocations.slice().reverse()).toEqual(funded.allocations);
    expect(cards).toEqual(before);
  });

  it.each(['avalanche', 'snowball'] as const)('accounts for every minor unit under %s', strategy => {
    for (const digits of [0, 2, 3, 4]) {
      const unit = 1 / 10 ** digits;
      const cards = [card({ balance: 2 * unit, minimumDue: unit, apr: 0 }),
        card({ issuer: 'Other', balance: 5 * unit, minimumDue: unit, apr: 0 })];
      const result = plan(cards, 10, 0, strategy, digits);
      expect(result.allocations.map(a => a.firstMonthly)).toEqual([2 / 10 ** digits, 5 / 10 ** digits]);
      expect(result.firstMonthUnused).toBe((10 * 10 ** digits - 7) / 10 ** digits);
      expect(result.result.totalPaid).toBe(7 / 10 ** digits);
      expect(result.interestSaved).toBe(0);
    }
  });

  it('keeps minimum-only forecasts independent when cards clear in different months', () => {
    const cards = [card({ balance: 100, minimumDue: 60, apr: 0.12 }),
      card({ issuer: 'Second', balance: 80, minimumDue: 30, apr: 0.24 })];
    // First card incurs 1 + 0.41. Second incurs 1.60 + 1.03 + 0.45.
    expect(plan(cards, 90, 0).baseline).toEqual({ status: 'paid_off', months: 3, totalInterest: 4.49, totalPaid: 184.49 });
  });

  it('recalculates interest and savings as the lump sum changes without repeating it', () => {
    const cards = [card({ balance: 100, minimumDue: 60, apr: 0.12 })];
    const date = new Date(2025, 0, 31, 15, 30);
    expect(plan(cards, 60, 60, 'avalanche', 2, date)).toMatchObject({
      result: { months: 1, totalInterest: 0.4, totalPaid: 100.4 }, interestSaved: 1.01, payoffDate: new Date(2025, 1, 28),
    });
    expect(plan(cards, 60, 80).interestSaved).toBe(1.21);
    expect(date).toEqual(new Date(2025, 0, 31, 15, 30));
  });

  it('counts only payments actually made through month 600 and preserves calendar boundaries', () => {
    const cards = [card({ balance: 602, minimumDue: 1, apr: 0 })];
    const run = (lump: number, date = new Date(2025, 0, 31)) => plan(cards, 1, lump, 'snowball', 2, date);
    expect(run(1)).toMatchObject({ result: { status: 'horizon_exceeded' }, payoffDate: null });
    expect(run(2)).toMatchObject({ result: { months: 600, totalPaid: 602 },
      payoffDate: new Date(2075, 0, 31), interestSaved: null });
    expect(run(600).payoffDate).toEqual(new Date(2025, 2, 31));
    expect(run(601, new Date(2025, 11, 31)).payoffDate).toEqual(new Date(2026, 0, 31));
    expect(run(601, new Date(8640000000000000)).payoffDate).toBeNull();
  });

  it('withholds comparisons for unsafe combined lifetime totals or interest', () => {
    const cards = ['First', 'Second'].map(issuer => card({ issuer, balance: 3e13, minimumDue: 3e12, apr: 1 }));
    expect(plan(cards, 6e12, 0)).toMatchObject({ baseline: { status: 'invalid_input' }, interestSaved: null });
    expect(plan([card({ balance: 1000, minimumDue: 1, apr: 12000 })], 1, 0))
      .toMatchObject({ result: { status: 'not_repaying' }, payoffDate: null, interestSaved: null });
  });
  it.each([[10.075, 1, 2], [10, 1.005, 2], [0.004, 0, 2], [1.5, 1, 0], [10, 0.0001, 3]])(
    'blocks the whole plan for balance %s and minimum %s at precision %i, even with a large lump sum',
    (balance, minimumDue, digits) => {
      const bad = card({ balance, minimumDue, lastFour: '9999' });
      const result = calculateRepaymentPlan([card(), bad], 5000, 60000, 'snowball', digits, anchor);
      expect(result.status).toBe('unsupported_precision');
      expect(result).not.toHaveProperty('allocations');
      expect(result).not.toHaveProperty('payoffDate');
      expect(bad).toMatchObject({ balance, minimumDue });
    });

  it('uses the same half-up charge for the first minimum cap and the recurring result', () => {
    const result = plan([card({ balance: 24.50, minimumDue: 20 })], 13, 12);
    // The lump sum leaves 12.50, so the first month owes 12.50 + 0.43.
    expect(result.minimumTotal).toBe(12.93);
    expect(result.allocations[0]).toMatchObject({ lumpSum: 12, firstMonthly: 12.93 });
    expect(result.result).toEqual({ status: 'paid_off', months: 1, totalInterest: 0.43, totalPaid: 24.93 });
  });

  it('matches the independently calculated mock-up schedule and does not count the lump sum twice', () => {
    const result = plan();
    expect(result.result).toEqual({ status: 'paid_off', months: 11, totalInterest: 7902.72, totalPaid: 50652.72 });
    expect(result.baseline).toEqual({ status: 'paid_off', months: 35, totalInterest: 30021.21, totalPaid: 72771.21 });
    expect(result).toMatchObject({ interestSaved: 22118.49, monthsSaved: 24, unusedLumpSum: 0 });
    expect(result.payoffDate).toEqual(new Date(2027, 8, 22));
    expect(result.baselineDate).toEqual(new Date(2029, 8, 22));
    expect(result.allocations[0]).toMatchObject({ lumpSum: 5000, firstMonthly: 4280 });
  });

  it('repeats the higher monthly budget, rather than treating it as another upfront payment', () => {
    const minimum = plan([card()], 2140, 0);
    const doubled = plan([card()], 4280, 0);
    expect(minimum.result).toEqual(minimum.baseline);
    expect(doubled.result.months!).toBeLessThan(minimum.result.months!);
    expect(doubled.result.totalInterest!).toBeLessThan(minimum.result.totalInterest!);
    expect(doubled.allocations[0].lumpSum).toBe(0);
  });

  it('reserves all minimums before extra funding, but not before the lump sum', () => {
    const cards = [card({ issuer: 'High', balance: 1000, minimumDue: 100, apr: 0.24 }), card({ issuer: 'Small', balance: 500, minimumDue: 50, apr: 0 })];
    const avalanche = plan(cards, 200, 300);
    const snowball = plan(cards, 200, 300, 'snowball');
    expect(avalanche.allocations).toEqual(expect.arrayContaining([
      expect.objectContaining({ issuer: 'High', lumpSum: 300, firstMonthly: 150 }),
      expect.objectContaining({ issuer: 'Small', lumpSum: 0, firstMonthly: 50 }),
    ]));
    expect(snowball.allocations).toEqual(expect.arrayContaining([
      expect.objectContaining({ issuer: 'High', lumpSum: 0, firstMonthly: 100 }),
      expect.objectContaining({ issuer: 'Small', lumpSum: 300, firstMonthly: 100 }),
    ]));
  });

  it('rolls freed payments over even if the budget initially equals all minimums', () => {
    // No-interest independent check: total principal 500 / monthly budget 100 = 5 months.
    const result = plan([card({ issuer: 'A', balance: 100, minimumDue: 50, apr: 0 }), card({ issuer: 'B', balance: 400, minimumDue: 50, apr: 0 })], 100, 0);
    expect(result.result).toEqual({ status: 'paid_off', months: 5, totalInterest: 0, totalPaid: 500 });
    expect(result.baseline.months).toBe(8);
  });

  it('spills lump-sum surplus onto the next priority card, without reserving minimums', () => {
    const result = plan([card({ issuer: 'High', balance: 100, minimumDue: 50, apr: 0.24 }), card({ issuer: 'Low', balance: 400, minimumDue: 50, apr: 0 })], 50, 150);
    expect(result.allocations).toEqual(expect.arrayContaining([
      expect.objectContaining({ issuer: 'High', lumpSum: 100, firstMonthly: 0 }),
      expect.objectContaining({ issuer: 'Low', lumpSum: 50, firstMonthly: 50 }),
    ]));
    expect(result.minimumTotal).toBe(50);
  });

  it('blocks forecasts and allocations below minimums, preserving an exact fractional shortfall', () => {
    const result = calculateRepaymentPlan([card({ minimumDue: 2140.25 })], 2140, 0, 'avalanche');
    expect(result).toEqual({ status: 'insufficient_funds', minimumTotal: 2140.25, shortfall: 0.25, missingCards: [] });
    expect(result).not.toHaveProperty('result');
    expect(result).not.toHaveProperty('allocations');
  });

  it('does not reduce a minimum proportionally after a partial lump sum', () => {
    expect(calculateRepaymentPlan([card({ balance: 1000, minimumDue: 100, apr: 0 })], 90, 500, 'snowball'))
      .toMatchObject({ status: 'insufficient_funds', minimumTotal: 100, shortfall: 10 });
    // When the debt itself is below the minimum, cap at debt including first-month interest.
    expect(plan([card({ balance: 1000, minimumDue: 100, apr: 0.12 })], 51, 950).minimumTotal).toBe(50.5);
  });

  it('caps final payments at paise precision and does not discard a sub-rupee residual', () => {
    const result = plan([card({ balance: 10.25, minimumDue: 1, apr: 0 })], 10, 0);
    expect(result.result).toEqual({ status: 'paid_off', months: 2, totalInterest: 0, totalPaid: 10.25 });
    expect(plan([card({ balance: 0.25, minimumDue: 0.25, apr: 0 })], 1, 0).firstMonthUnused).toBe(0.75);
  });

  it('excludes excess lump sums and monthly budgets from lifetime totals', () => {
    const result = plan([card({ balance: 100, minimumDue: 50, apr: 0.12 })], 500, 200);
    expect(result).toMatchObject({ unusedLumpSum: 100, firstMonthUnused: 500, payoffDate: anchor });
    expect(result.result).toEqual({ status: 'paid_off', months: 0, totalInterest: 0, totalPaid: 100 });
    expect(plan([card({ balance: 100, minimumDue: 50, apr: 0.12 })], 500, 0).firstMonthUnused).toBe(399);
  });

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER])('rejects invalid monthly budget %s', monthly => {
    expect(calculateRepaymentPlan([card()], monthly, 0, 'avalanche').status).toBe('invalid_input');
  });
  it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER])('rejects invalid lump sum %s', lump => {
    expect(calculateRepaymentPlan([card()], 4280, lump, 'avalanche').status).toBe('invalid_input');
  });
  it('does not coerce missing amounts into zero or allow invalid recorded amounts/rates', () => {
    for (const missing of [{ balance: null }, { minimumDue: null }]) expect(calculateRepaymentPlan([card(missing)], 4280, 0, 'avalanche').status).toBe('missing_inputs');
    for (const invalid of [{ balance: NaN }, { balance: -1 }, { minimumDue: -1 }, { minimumDue: 50000 }, { apr: -1 }, { apr: Infinity }]) {
      expect(calculateRepaymentPlan([card(invalid)], 4280, 0, 'avalanche').status).toBe('invalid_input');
    }
    expect(calculateRepaymentPlan([card()], 4280, 0, 'avalanche', 6).status).toBe('invalid_input');
  });

  it('reports non-repayment and horizon failures without fabricated payoff dates or savings', () => {
    const stuck = plan([card({ balance: 10000, minimumDue: 1, apr: 0.408 })], 1, 0);
    expect(stuck).toMatchObject({ result: { status: 'not_repaying' }, payoffDate: null, interestSaved: null, monthsSaved: null });
    const slow = plan([card({ balance: 1000, minimumDue: 1, apr: 0 })], 1, 0);
    expect(slow).toMatchObject({ result: { status: 'horizon_exceeded' }, payoffDate: null, interestSaved: null });
    expect(plan([card({ balance: 600, minimumDue: 1, apr: 0 })], 1, 0).result.months).toBe(600);
  });

  it('allows a completed plan when the baseline cannot repay, but not invented savings', () => {
    const result = plan([card({ balance: 1000, minimumDue: 1, apr: 0.12 })], 100, 0);
    expect(result.result.status).toBe('paid_off');
    expect(result.baseline.status).toBe('not_repaying');
    expect(result.interestSaved).toBeNull();
    expect(result.payoffDate).not.toBeNull();
  });

  it('retains zero interest, single-card equivalence and input-order independence', () => {
    const cards = [card({ issuer: 'B', balance: 100, minimumDue: 10, apr: 0 }), card({ issuer: 'A', balance: 200, minimumDue: 10, apr: 0 })];
    const a = plan(cards, 50, 50);
    const b = plan([...cards].reverse(), 50, 50);
    expect(a.result).toEqual(b.result);
    expect(a.allocations.slice().sort((a, b) => a.issuer.localeCompare(b.issuer)))
      .toEqual(b.allocations.slice().sort((a, b) => a.issuer.localeCompare(b.issuer)));
    expect(a.result.totalInterest).toBe(0);
    expect(plan()).toEqual(plan([card()], 4280, 5000, 'snowball'));
  });

  it('clamps month-end dates from the original anchor and handles invalid dates honestly', () => {
    const cards = [card({ balance: 100, minimumDue: 100, apr: 0 })];
    expect(plan(cards, 100, 0, 'avalanche', 2, new Date(2024, 0, 31)).payoffDate).toEqual(new Date(2024, 1, 29));
    expect(plan(cards, 100, 0, 'avalanche', 2, new Date(NaN)).payoffDate).toBeNull();
  });

  it.each([0, 2, 3])('reconciles totals for %i minor-unit digits without mutating inputs', decimals => {
    const cards = [card({ issuer: 'A', balance: 100, minimumDue: 10, apr: 0.12 }), card({ issuer: 'B', balance: 50, minimumDue: 5, apr: 0 })];
    const before = structuredClone(cards);
    const result = plan(cards, 30, 20, 'avalanche', decimals);
    expect(cards).toEqual(before);
    expect(result.result.totalPaid).toBeCloseTo(150 + result.result.totalInterest!, decimals);
    expect(result.allocations.reduce((sum, card) => sum + card.lumpSum, 0) + result.unusedLumpSum).toBe(20);
    expect(result.allocations.reduce((sum, card) => sum + card.firstMonthly, 0) + result.firstMonthUnused).toBe(30);
  });

  it('ignores newer bills until their actual timestamp and never revives older paid debt', () => {
    const current = paymentStatement({ id: 'oct', totalDue: 1200 });
    const next = paymentStatement({ id: 'nov', totalDue: 9000, statementDate: new Date(2026, 10, 1, 12) });
    expect(repaymentCardsFromStatements([next, current], anchor).map(card => card.balance)).toEqual([1200]);
    expect(repaymentCardsFromStatements([next, { ...current, isPaid: true }], anchor)).toEqual([]);
    expect(repaymentCardsFromStatements([current, next], new Date(2026, 10, 1, 12))[0].balance).toBe(9000);
  });

  it('selects latest statements, respects confirmed-paid cards and carries APR provenance', () => {
    const old = paymentStatement({ id: 'old', statementDate: new Date(2026, 8, 2), totalDue: 5000 });
    const latest = paymentStatement({ id: 'latest', totalDue: 1000, apr: undefined });
    expect(repaymentCardsFromStatements([old, latest], anchor)).toEqual([expect.objectContaining({ balance: 1000, aprAssumed: true })]);
    expect(repaymentCardsFromStatements([old, { ...latest, isPaid: true }], anchor)).toEqual([]);
    expect(repaymentCardsFromStatements([{ ...latest, apr: 0 }], anchor)[0]).toMatchObject({ apr: 0, aprAssumed: false });
  });
});
