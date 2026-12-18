import { describe, it, expect, beforeEach } from 'vitest';

import { useCreditCardStore, createCreditCardStatement } from '@/lib/store/creditCardStore';
import type { CreditCardStatement } from '@/types/creditCard';
import { groupStatementsByCard } from '@/lib/creditCard/statementGrouping';
import { makeTransaction } from '@tests/unit/factories';
import { SourceType, Category } from '@/types';

beforeEach(() => {
  useCreditCardStore.setState({ statements: [], isParsing: false });
});

function makeStatement(overrides: Partial<CreditCardStatement> = {}): CreditCardStatement {
  return {
    id: 'stmt-1',
    fileName: 'statement.pdf',
    parseDate: new Date('2024-06-01'),
    cardLastFour: '1234',
    cardIssuer: 'HDFC',
    statementPeriod: { start: new Date('2024-05-01'), end: new Date('2024-05-31') },
    statementDate: new Date('2024-06-01'),
    paymentDueDate: new Date('2024-06-20'),
    totalDue: 50000,
    minimumDue: 2500,
    creditLimit: 200000,
    availableCredit: 150000,
    previousBalance: 45000,
    paymentsReceived: 45000,
    purchasesAndCharges: 50000,
    interestCharged: 0,
    lateFee: 0,
    isPaid: false,
    ...overrides,
  };
}

describe('creditCardStore', () => {
  describe('07D missing and out-of-order date evidence', () => {
    it('retains an unpaid statement with no deadline through persistence without fabricating overdue status', async () => {
      useCreditCardStore.getState().addStatement(makeStatement({ statementDate: null,
        statementPeriod: { start: null, end: null }, lastTransactionDate: new Date('2025-11-27'), paymentDueDate: null }));
      await useCreditCardStore.persist.rehydrate();
      expect(useCreditCardStore.getState().statements[0]).toMatchObject({ statementDate: null,
        statementPeriod: { start: null, end: null }, paymentDueDate: null, lastTransactionDate: new Date('2025-11-27') });
      expect(useCreditCardStore.getState().getDueDates()[0]).toMatchObject({ dueDate: null, daysUntilDue: null, isOverdue: false, totalDue: 50000 });
      expect(useCreditCardStore.getState().getUnpaidStatements()).toHaveLength(1);
    });
    it('does not replace a newer points snapshot when an older statement is imported afterwards', () => {
      const points = { openingBalance: 0, earned: 100, redeemed: 0, expired: 0, closingBalance: 100 };
      useCreditCardStore.getState().addStatements([
        makeStatement({ id: 'nov', statementDate: null, statementPeriod: { start: null, end: new Date('2025-11-30') }, rewardPoints: { ...points, closingBalance: 200 } }),
        makeStatement({ id: 'oct', statementDate: new Date('2025-10-02'), rewardPoints: points }),
      ]);
      expect(useCreditCardStore.getState().getRewardPointsAnalysis()).toMatchObject({ totalPointsAllCards: 200,
        byCard: [{ currentBalance: 200, totalEarned: 200 }] });
      expect(useCreditCardStore.getState().getDueDates(new Date('2025-12-01')).map(bill => bill.statementId)).toEqual(['nov']);
    });
    it('keeps cashback with unknown dates visible without assigning it to the upload month', () => {
      useCreditCardStore.getState().addStatement(makeStatement({ statementDate: null,
        statementPeriod: { start: null, end: null }, cashbackEarned: 50 }));
      expect(useCreditCardStore.getState().getCashbackAnalysis().byCard[0].cashbackByPeriod).toEqual([{ period: 'Date unknown', cashback: 50,
        coverage: { value: 50, knownCount: 1, totalCount: 1, missingIds: [] } }]);
    });
    it('does not claim an on-time payment rate when all deadlines are unknown', () => {
      useCreditCardStore.getState().addStatement(makeStatement({ statementDate: new Date(), paymentDueDate: null, paymentsReceived: 50000 }));
      expect(useCreditCardStore.getState().getPaymentBehavior(6)).toMatchObject({ fullPayRate: null, onTimeRate: null, unknownDueDateCount: 1 });
    });
  });
  describe('addStatement', () => {
    it('appends a statement', () => {
      useCreditCardStore.getState().addStatement(makeStatement());
      expect(useCreditCardStore.getState().statements).toHaveLength(1);
    });

    it('preserves existing statements', () => {
      useCreditCardStore.getState().addStatement(makeStatement({ id: 's1' }));
      useCreditCardStore.getState().addStatement(makeStatement({ id: 's2' }));
      expect(useCreditCardStore.getState().statements).toHaveLength(2);
    });
  });

  describe('addStatements', () => {
    it('adds multiple statements at once', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ id: 's1' }),
        makeStatement({ id: 's2' }),
      ]);
      expect(useCreditCardStore.getState().statements).toHaveLength(2);
    });
  });

  describe('clearStatements', () => {
    it('removes all statements', () => {
      useCreditCardStore.getState().addStatement(makeStatement());
      useCreditCardStore.getState().clearStatements();
      expect(useCreditCardStore.getState().statements).toHaveLength(0);
    });
  });

  describe('markStatementPaid', () => {
    it('marks matching statement as paid', () => {
      useCreditCardStore.getState().addStatement(makeStatement({ id: 's1' }));
      const paidDate = new Date('2024-06-15');
      useCreditCardStore.getState().markStatementPaid('s1', paidDate, 50000);

      const stmt = useCreditCardStore.getState().statements[0];
      expect(stmt.isPaid).toBe(true);
      expect(stmt.paidDate).toEqual(paidDate);
      expect(stmt.paidAmount).toBe(50000);
    });

    it('defaults paidAmount to totalDue when not provided', () => {
      useCreditCardStore.getState().addStatement(makeStatement({ id: 's1', totalDue: 30000 }));
      useCreditCardStore.getState().markStatementPaid('s1', new Date());

      expect(useCreditCardStore.getState().statements[0].paidAmount).toBe(30000);
    });

    it('does not affect other statements', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ id: 's1' }),
        makeStatement({ id: 's2' }),
      ]);
      useCreditCardStore.getState().markStatementPaid('s1', new Date());

      expect(useCreditCardStore.getState().statements[1].isPaid).toBe(false);
    });
  });

  describe('updateStatement', () => {
    it('updates matching statement', () => {
      useCreditCardStore.getState().addStatement(makeStatement({ id: 's1' }));
      useCreditCardStore.getState().updateStatement('s1', { totalDue: 60000 });

      expect(useCreditCardStore.getState().statements[0].totalDue).toBe(60000);
    });

    it('preserves other fields', () => {
      useCreditCardStore.getState().addStatement(makeStatement({ id: 's1' }));
      useCreditCardStore.getState().updateStatement('s1', { totalDue: 60000 });

      const stmt = useCreditCardStore.getState().statements[0];
      expect(stmt.cardIssuer).toBe('HDFC');
      expect(stmt.minimumDue).toBe(2500);
    });
  });

  describe('card histories and current bills', () => {
    it('separates cards that share only an issuer or only the last four digits', () => {
      const store = useCreditCardStore.getState();
      store.addStatements([
        makeStatement({ id: 'current' }),
        makeStatement({ id: 'other-card', cardLastFour: '5678' }),
        makeStatement({ id: 'other-bank', cardIssuer: 'SBI' }),
        makeStatement({ id: 'older', statementDate: new Date('2024-05-01'),
          statementPeriod: { start: new Date('2024-04-01'), end: new Date('2024-04-30') },
          paymentDueDate: new Date('2024-05-20') }),
      ]);
      const histories = groupStatementsByCard(useCreditCardStore.getState().statements);
      expect([...histories.values()].map(rows => rows.map(row => row.id).sort())).toEqual(
        expect.arrayContaining([['current', 'older'], ['other-card'], ['other-bank']]));
      expect(histories.size).toBe(3);
      expect(store.getDueDates(new Date('2024-06-10')).map(row => row.statementId).sort())
        .toEqual(['current', 'other-bank', 'other-card']);
    });

    it('returns no history or bill when there are no statements', () => {
      const store = useCreditCardStore.getState();
      expect(groupStatementsByCard(store.statements).size).toBe(0);
      expect(store.getDueDates()).toEqual([]);
    });
  });

  describe('getStatementsByIssuer', () => {
    it('filters by issuer', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ id: 's1', cardIssuer: 'HDFC' }),
        makeStatement({ id: 's2', cardIssuer: 'HDFC' }),
        makeStatement({ id: 's3', cardIssuer: 'SBI' }),
      ]);

      expect(useCreditCardStore.getState().getStatementsByIssuer('HDFC')).toHaveLength(2);
    });
  });

  it.each([true, false])('selects the latest bill regardless of import order (newest first: %s)', newestFirst => {
    const store = useCreditCardStore.getState();
    const bills = [makeStatement({ id: 'june' }), makeStatement({ id: 'july',
      statementPeriod: { start: new Date('2024-06-01'), end: new Date('2024-06-30') },
      statementDate: new Date('2024-07-01'), paymentDueDate: new Date('2024-07-20') })];
    store.addStatements(newestFirst ? bills.reverse() : bills);
    expect(store.getDueDates(new Date('2024-06-15')).map(bill => bill.statementId)).toEqual(['june']);
    expect(store.getDueDates(new Date('2024-07-15')).map(bill => bill.statementId)).toEqual(['july']);
  });

  describe('getAllUniqueCards', () => {
    it('returns deduplicated cards', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ cardIssuer: 'HDFC', cardLastFour: '1234' }),
        makeStatement({ cardIssuer: 'HDFC', cardLastFour: '1234' }),
        makeStatement({ cardIssuer: 'SBI', cardLastFour: '5678' }),
      ]);

      const cards = useCreditCardStore.getState().getAllUniqueCards();
      expect(cards).toHaveLength(2);
    });

    it('preserves cardHolder from first occurrence', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ cardIssuer: 'HDFC', cardLastFour: '1234', cardHolder: 'John' }),
        makeStatement({ cardIssuer: 'HDFC', cardLastFour: '1234' }),
      ]);

      const cards = useCreditCardStore.getState().getAllUniqueCards();
      expect(cards[0].cardHolder).toBe('John');
    });
  });

  describe('getTotalOutstanding', () => {
    it('does not substitute an older known amount for the latest unknown due', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ id: 'older', statementDate: new Date('2024-05-01'), totalDue: 500 }),
        makeStatement({ id: 'newer', statementDate: new Date('2024-06-01'), totalDue: null }),
        makeStatement({ id: 'known', cardLastFour: '5678', totalDue: 1200 }),
      ]);
      expect(useCreditCardStore.getState().getTotalOutstanding()).toEqual({
        value: 1200, knownCount: 1, totalCount: 2, missingIds: ['HDFC ****1234'],
      });
    });
    it('sums totalDue from most recent statement of each card', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ cardIssuer: 'HDFC', cardLastFour: '1234', totalDue: 50000, statementDate: new Date('2024-06-01') }),
        makeStatement({ cardIssuer: 'HDFC', cardLastFour: '1234', totalDue: 30000, statementDate: new Date('2024-01-01') }),
        makeStatement({ cardIssuer: 'SBI', cardLastFour: '5678', totalDue: 20000, statementDate: new Date('2024-06-01') }),
      ]);

      expect(useCreditCardStore.getState().getTotalOutstanding().value).toBe(70000);
    });

    it('returns 0 with no statements', () => {
      expect(useCreditCardStore.getState().getTotalOutstanding().value).toBe(0);
    });

    it('REGRESSION: excludes paid statements (isPaid → 0 outstanding, not totalDue)', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ cardIssuer: 'HDFC', cardLastFour: '1234', totalDue: 50000, isPaid: true }),
        makeStatement({ cardIssuer: 'SBI', cardLastFour: '5678', totalDue: 20000, isPaid: false }),
      ]);
      // HDFC paid → 0; SBI unpaid → 20000. Old code summed raw totalDue → 70000.
      expect(useCreditCardStore.getState().getTotalOutstanding().value).toBe(20000);
    });
  });

  describe('getTotalCreditLimit', () => {
    it('sums creditLimit from most recent statement of each card', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ cardIssuer: 'HDFC', cardLastFour: '1234', creditLimit: 200000, statementDate: new Date('2024-06-01') }),
        makeStatement({ cardIssuer: 'SBI', cardLastFour: '5678', creditLimit: 100000, statementDate: new Date('2024-06-01') }),
      ]);

      expect(useCreditCardStore.getState().getTotalCreditLimit().value).toBe(300000);
    });
  });

  describe('getUtilization', () => {
    it('uses the same qualifying cards in numerator and denominator', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ id: 'known', totalDue: 1000, creditLimit: 10000 }),
        makeStatement({ id: 'no-due', cardLastFour: '5678', totalDue: null, creditLimit: 90000 }),
        makeStatement({ id: 'no-limit', cardLastFour: '9012', totalDue: 5000, creditLimit: null }),
      ]);
      expect(useCreditCardStore.getState().getUtilization()).toMatchObject({
        aggregate: 0.1, totalDue: 1000, totalLimit: 10000, eligibleCount: 1,
        missingIds: ['HDFC ****5678', 'HDFC ****9012'],
      });
    });
    it('calculates per-card and aggregate utilization', () => {
      useCreditCardStore.getState().addStatement(
        makeStatement({ cardIssuer: 'HDFC', cardLastFour: '1234', totalDue: 50000, creditLimit: 200000 }),
      );

      const result = useCreditCardStore.getState().getUtilization();
      expect(result.aggregate).toBeCloseTo(0.25);
      expect(result.totalDue).toBe(50000);
      expect(result.totalLimit).toBe(200000);

      const perCard = result.perCard.get('HDFC-1234');
      expect(perCard).toBeDefined();
      expect(perCard!.utilization).toBeCloseTo(0.25);
    });

    it('handles zero creditLimit gracefully', () => {
      useCreditCardStore.getState().addStatement(
        makeStatement({ totalDue: 50000, creditLimit: 0 }),
      );

      const result = useCreditCardStore.getState().getUtilization();
      expect(result.aggregate).toBeNull();
      const perCard = result.perCard.get('HDFC-1234');
      expect(perCard!.utilization).toBeNull();
      expect(perCard!.reason).toBe('Credit limit must be greater than zero');
    });

    it('returns unavailable utilization with no statements', () => {
      const result = useCreditCardStore.getState().getUtilization();
      expect(result.aggregate).toBeNull();
      expect(result.totalDue).toBe(0);
    });

    it('REGRESSION: a paid card contributes 0 outstanding but keeps its limit in the denominator', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ cardIssuer: 'HDFC', cardLastFour: '1234', totalDue: 50000, creditLimit: 200000, isPaid: true }),
        makeStatement({ cardIssuer: 'SBI', cardLastFour: '5678', totalDue: 20000, creditLimit: 100000, isPaid: false }),
      ]);
      const result = useCreditCardStore.getState().getUtilization();
      // SBI 20000 owed / 300000 total limit.
      expect(result.aggregate).toBeCloseTo(20000 / 300000);
      expect(result.totalDue).toBe(20000);
      expect(result.totalLimit).toBe(300000);
      const hdfc = result.perCard.get('HDFC-1234')!;
      expect(hdfc.utilization).toBe(0);
      expect(hdfc.totalDue).toBe(0);
    });
  });

  describe('getDueDates', () => {
    it('returns due dates for unpaid statements', () => {
      useCreditCardStore.getState().addStatement(
        makeStatement({ paymentDueDate: new Date('2029-06-20'), isPaid: false }),
      );

      const result = useCreditCardStore.getState().getDueDates();
      expect(result).toHaveLength(1);
      expect(result[0].daysUntilDue).toBeGreaterThan(0);
      expect(result[0].isOverdue).toBe(false);
    });

    it('skips paid statements', () => {
      useCreditCardStore.getState().addStatement(
        makeStatement({ isPaid: true, paidDate: new Date() }),
      );

      expect(useCreditCardStore.getState().getDueDates()).toHaveLength(0);
    });

    it('marks overdue when due date is in the past', () => {
      useCreditCardStore.getState().addStatement(
        makeStatement({ paymentDueDate: new Date('2020-01-01'), isPaid: false }),
      );

      const result = useCreditCardStore.getState().getDueDates();
      expect(result[0].isOverdue).toBe(true);
      expect(result[0].daysUntilDue).toBeLessThan(0);
    });
  });

  describe('getPaymentBehavior', () => {
    it('includes exactly the selected calendar months and excludes both adjacent boundary rows', () => {
      const entries: [string, Date, number, boolean, number][] = [
        ['before', new Date(2025, 6, 31, 23, 59, 59, 999), 1000, true, 100],
        ['start', new Date(2025, 7, 1), 1, true, 0],
        ['middle', new Date(2025, 8, 15), 2, false, 5],
        ['end', new Date(2025, 9, 31, 23, 59, 59, 999), 4, false, 0],
        ['after', new Date(2025, 10, 1), 2000, true, 200],
      ];
      useCreditCardStore.getState().addStatements(entries.map(([id, statementDate, interestCharged, isPaid, lateFee], index) =>
        makeStatement({ id, cardLastFour: String(1000 + index), statementDate, interestCharged, isPaid, lateFee })));
      const result = useCreditCardStore.getState().getPaymentBehavior(3, new Date(2026, 9, 29), new Date(2025, 9, 15));
      expect(result.period).toEqual({ start: new Date(2025, 7, 1), end: new Date(2025, 9, 31, 23, 59, 59, 999) });
      expect(result).toMatchObject({ statementCount: 3, totalInterestPaid: 7,
        interestCoverage: { knownCount: 3, totalCount: 3 },
        paymentEvidence: { userConfirmedCount: 1, unknownSettlementCount: 2, lateFeeCount: 1, noLateFeeCount: 2 } });
    });

    it('keeps future instants excluded even within a selected current or future calendar month', () => {
      const now = new Date(2026, 9, 29, 12);
      useCreditCardStore.getState().addStatements([
        makeStatement({ id: 'past', statementDate: new Date(2026, 9, 29, 11), interestCharged: 3 }),
        makeStatement({ id: 'exact-now', statementDate: now, interestCharged: 5 }),
        makeStatement({ id: 'future', statementDate: new Date(now.getTime() + 1), interestCharged: 999 }),
        makeStatement({ id: 'next-month', statementDate: new Date(2026, 10, 1), interestCharged: 999 }),
      ]);
      expect(useCreditCardStore.getState().getPaymentBehavior(1, now)).toMatchObject({ statementCount: 2, totalInterestPaid: 8 });
      const future = useCreditCardStore.getState().getPaymentBehavior(1, now, new Date(2026, 10, 1));
      expect(future.statementCount).toBe(0);
      expect(future.period).toEqual({ start: new Date(2026, 10, 1), end: new Date(2026, 10, 30, 23, 59, 59, 999) });
    });

    it.each([
      [1, new Date(2024, 1, 29), new Date(2024, 1, 1), new Date(2024, 1, 29, 23, 59, 59, 999)],
      [3, new Date(2025, 0, 31), new Date(2024, 10, 1), new Date(2025, 0, 31, 23, 59, 59, 999)],
      [12, new Date(2025, 11, 1), new Date(2025, 0, 1), new Date(2025, 11, 31, 23, 59, 59, 999)],
    ] as const)('uses calendar boundaries for %i months across leap/year boundaries', (months, ending, start, end) => {
      expect(useCreditCardStore.getState().getPaymentBehavior(months, new Date(2026, 9, 29), ending).period).toEqual({ start, end });
    });

    it.each([0, -1, 1.5, NaN, Infinity])('rejects invalid duration %s', months => {
      expect(() => useCreditCardStore.getState().getPaymentBehavior(months)).toThrow('positive whole months');
    });

    it('rejects invalid date anchors and retains undated evidence outside an empty selected month', () => {
      expect(() => useCreditCardStore.getState().getPaymentBehavior(3, new Date(NaN))).toThrow('valid dates');
      expect(() => useCreditCardStore.getState().getPaymentBehavior(3, new Date(), new Date(NaN))).toThrow('valid dates');
      useCreditCardStore.getState().addStatement(makeStatement({ statementDate: null, statementPeriod: { start: null, end: null }, lastTransactionDate: null }));
      expect(useCreditCardStore.getState().getPaymentBehavior(1, new Date(2026, 9, 29), new Date(2025, 9, 1)))
        .toMatchObject({ statementCount: 0, undatedStatementCount: 1, fullPayRate: null, onTimeRate: null });
    });

    it('counts manual confirmation separately across cards, periods and persisted reloads', async () => {
      const now = new Date();
      useCreditCardStore.getState().addStatements([
        makeStatement({ id: 'paid', statementDate: now, cardLastFour: '1111' }),
        makeStatement({ id: 'other-card', statementDate: now, cardLastFour: '2222' }),
        makeStatement({ id: 'old', statementDate: new Date(2000, 0, 1), isPaid: true }),
      ]);
      useCreditCardStore.getState().markStatementPaid('paid', now, 50000);
      await useCreditCardStore.persist.rehydrate();
      const result = useCreditCardStore.getState().getPaymentBehavior(6);
      expect(result).toMatchObject({ fullPayRate: null, onTimeRate: null, statementCount: 2,
        paymentEvidence: { userConfirmedCount: 1, unknownSettlementCount: 1 } });
      useCreditCardStore.getState().updateStatement('paid', { isPaid: false });
      expect(useCreditCardStore.getState().getPaymentBehavior(6).paymentEvidence)
        .toMatchObject({ userConfirmedCount: 0, unknownSettlementCount: 2 });
    });
    it('uses only known payment and fee observations, without interpreting absence as timely payment', () => {
      const now = new Date();
      const statementDate = new Date(now.getFullYear(), now.getMonth(), 1);
      useCreditCardStore.getState().addStatements([
        makeStatement({ id: 'known-zero', statementDate, totalDue: 100, paymentsReceived: 100, lateFee: 0,
          interestCharged: 0 }),
        makeStatement({ id: 'unknown-payment', statementDate, cardLastFour: '5678', paymentsReceived: null,
          lateFee: null, interestCharged: null }),
      ]);
      expect(useCreditCardStore.getState().getPaymentBehavior(6)).toMatchObject({
        fullPayRate: null, onTimeRate: null, fullPayEligibleCount: 0, onTimeEligibleCount: 0,
        paymentEvidence: { noLateFeeCount: 1, unknownLateFeeCount: 1, unknownSettlementCount: 2 },
        statementCount: 2, totalInterestPaid: 0,
        interestCoverage: { value: 0, knownCount: 1, totalCount: 2, missingIds: ['unknown-payment'] },
      });
      useCreditCardStore.getState().updateStatement('known-zero', { paymentsReceived: null, lateFee: null, interestCharged: null });
      expect(useCreditCardStore.getState().getPaymentBehavior(6)).toMatchObject({
        fullPayRate: null, onTimeRate: null, fullPayEligibleCount: 0, onTimeEligibleCount: 0, totalInterestPaid: null,
      });
    });
    it('does not assign payment rates when there is no statement evidence', () => {
      const result = useCreditCardStore.getState().getPaymentBehavior(6);
      expect(result.statementCount).toBe(0);
      expect(result.fullPayRate).toBeNull();
      expect(result.onTimeRate).toBeNull();
    });

    it('does not compare prior-cycle credits with the new bill', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ id: 's1', totalDue: 50000, paymentsReceived: 50000, statementDate: new Date() }),
        makeStatement({ id: 's2', totalDue: 30000, paymentsReceived: 15000, statementDate: new Date() }),
      ]);

      const result = useCreditCardStore.getState().getPaymentBehavior(6);
      expect(result.fullPayRate).toBeNull();
      expect(result.fullPayEligibleCount).toBe(0);
    });

    it('keeps late-fee observations separate from payment timing', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ id: 's1', lateFee: 0, statementDate: new Date() }),
        makeStatement({ id: 's2', lateFee: 500, statementDate: new Date() }),
      ]);

      const result = useCreditCardStore.getState().getPaymentBehavior(6);
      expect(result.onTimeRate).toBeNull();
      expect(result.paymentEvidence).toMatchObject({ noLateFeeCount: 1, lateFeeCount: 1 });
    });

    it('calculates total interest paid', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ id: 's1', interestCharged: 1500, statementDate: new Date() }),
        makeStatement({ id: 's2', interestCharged: 2000, statementDate: new Date() }),
      ]);

      const result = useCreditCardStore.getState().getPaymentBehavior(6);
      expect(result.totalInterestPaid).toBe(3500);
    });
  });

  describe('getCashbackAnalysis', () => {
    it('calculates total cashback across cards', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ id: 's1', cardIssuer: 'HDFC', cardLastFour: '1234', cashbackEarned: 500, purchasesAndCharges: 50000, statementDate: new Date('2024-01-15') }),
        makeStatement({ id: 's2', cardIssuer: 'HDFC', cardLastFour: '1234', cashbackEarned: 300, purchasesAndCharges: 30000, statementDate: new Date('2024-02-15') }),
      ]);

      const result = useCreditCardStore.getState().getCashbackAnalysis();
      expect(result.totalCashbackAllCards).toBe(800);
      expect(result.byCard).toHaveLength(1);
      expect(result.byCard[0].totalCashback).toBe(800);
      expect(result.byCard[0]).not.toHaveProperty('averageCashbackRate');
      expect(result).not.toHaveProperty('bestCard');
    });

    it('retains delayed cashback even when the reporting statement has no purchases', () => {
      useCreditCardStore.getState().addStatement(
        makeStatement({ purchasesAndCharges: 0, cashbackEarned: 500 }),
      );

      const result = useCreditCardStore.getState().getCashbackAnalysis();
      expect(result.totalCashbackAllCards).toBe(500);
      expect(result.byCard[0].totalCashback).toBe(500);
      expect(result.byCard[0]).not.toHaveProperty('averageCashbackRate');
    });

    it('retains each card amount without ranking cards by inferred rates', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ cardIssuer: 'HDFC', cardLastFour: '1234', cashbackEarned: 500, purchasesAndCharges: 50000, statementDate: new Date('2024-01-15') }),
        makeStatement({ cardIssuer: 'SBI', cardLastFour: '5678', cashbackEarned: 1000, purchasesAndCharges: 20000, statementDate: new Date('2024-01-15') }),
      ]);

      const result = useCreditCardStore.getState().getCashbackAnalysis();
      expect(result.totalCashbackAllCards).toBe(1500);
      expect(result.byCard.map(card => [card.cardIssuer, card.totalCashback])).toEqual([
        ['HDFC', 500], ['SBI', 1000],
      ]);
      expect(result).not.toHaveProperty('bestCard');
      for (const card of result.byCard) expect(card).not.toHaveProperty('averageCashbackRate');
    });
  });

  describe('getPaymentRecommendations', () => {
    it('blocks recommendations for unknown inputs while ignoring zero and paid balances', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ id: 'unknown', totalDue: null }),
        makeStatement({ id: 'no-minimum', cardLastFour: '5678', totalDue: 100, minimumDue: null }),
        makeStatement({ id: 'zero', cardLastFour: '9012', totalDue: 0, minimumDue: null }),
        makeStatement({ id: 'paid', cardLastFour: '3456', totalDue: null, minimumDue: null, isPaid: true }),
      ]);
      const recommendation = useCreditCardStore.getState().getPaymentRecommendations(100, 'avalanche');
      expect(recommendation.status).toBe('missing_inputs');
      expect(recommendation.missingCards).toEqual(['HDFC ****1234', 'HDFC ****5678']);
      expect(recommendation.cardPayments).toEqual([]);
      expect(recommendation.totalDebt).toBe(100);
    });

    it('allocates full payment to single card via avalanche', () => {
      useCreditCardStore.getState().addStatement(makeStatement({ totalDue: 50000 }));

      const result = useCreditCardStore.getState().getPaymentRecommendations(10000, 'avalanche');

      expect(result.strategy).toBe('avalanche');
      expect(result.totalDebt).toBe(50000);
      expect(result.availableForPayment).toBe(10000);
      expect(result.cardPayments).toHaveLength(1);
      expect(result.cardPayments[0].recommendedPayment).toBe(10000);
    });

    it('allocates full payment to single card via snowball', () => {
      useCreditCardStore.getState().addStatement(makeStatement({ totalDue: 50000 }));

      const result = useCreditCardStore.getState().getPaymentRecommendations(10000, 'snowball');

      expect(result.strategy).toBe('snowball');
      expect(result.cardPayments).toHaveLength(1);
      expect(result.cardPayments[0].recommendedPayment).toBe(10000);
    });
  });

  describe('getDebtTrapAnalysis', () => {
    it('cannot establish payment health from credits matching the new bill', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ id: 's1', statementDate: new Date('2024-01-15'), totalDue: 50000, paymentsReceived: 50000 }),
        makeStatement({ id: 's2', statementDate: new Date('2024-02-15'), totalDue: 50000, paymentsReceived: 50000 }),
      ]);

      const result = useCreditCardStore.getState().getDebtTrapAnalysis();

      expect(result.cards).toHaveLength(1);
      expect(result.cards[0].riskLevel).toBe('unassessed');
      expect(result.overallRiskLevel).toBe('unassessed');
      expect(result).not.toHaveProperty('totalRevolvingDebt');
    });
  });

  describe('getRewardPointsAnalysis', () => {
    it('does not present an older points balance as the latest balance', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ id: 'old', statementDate: new Date('2024-05-01'), rewardPoints: {
          openingBalance: 80, earned: 20, redeemed: 0, expired: 0, closingBalance: 100,
        } }),
        makeStatement({ id: 'latest', statementDate: new Date('2024-06-01') }),
      ]);
      const analysis = useCreditCardStore.getState().getRewardPointsAnalysis();
      expect(analysis.totalPointsAllCards).toBeNull();
      expect(analysis.byCard[0]).toMatchObject({ currentBalance: null, totalEarned: 20,
        earnedCoverage: { knownCount: 1, totalCount: 2, missingIds: ['latest'] }, expiryKnown: false });
    });
    it('aggregates reward points across statements', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({
          id: 's1',
          cardIssuer: 'HDFC',
          cardLastFour: '1234',
          purchasesAndCharges: 50000,
          rewardPoints: {
            openingBalance: 1000,
            earned: 500,
            redeemed: 200,
            expired: 0,
            closingBalance: 1300,
            expiringNext: 100,
            expiringNextDate: new Date('2030-06-01'),
          },
        }),
      ]);

      const result = useCreditCardStore.getState().getRewardPointsAnalysis();
      expect(result.totalPointsAllCards).toBe(1300);
      expect(result.byCard).toHaveLength(1);
      expect(result.byCard[0].totalEarned).toBe(500);
      expect(result.byCard[0].totalRedeemed).toBe(200);
    });

    it('tracks expiring points within 90-day window', () => {
      const soonDate = new Date();
      soonDate.setDate(soonDate.getDate() + 30);

      useCreditCardStore.getState().addStatement(
        makeStatement({
          rewardPoints: {
            openingBalance: 1000,
            earned: 100,
            redeemed: 0,
            expired: 0,
            closingBalance: 1100,
            expiringNext: 200,
            expiringNextDate: soonDate,
          },
        }),
      );

      const result = useCreditCardStore.getState().getRewardPointsAnalysis();
      expect(result.expiringSoon).toHaveLength(1);
      expect(result.expiringSoon[0].points).toBe(200);
    });

    it('does not flag far-future expiry', () => {
      const farDate = new Date();
      farDate.setFullYear(farDate.getFullYear() + 1);

      useCreditCardStore.getState().addStatement(
        makeStatement({
          rewardPoints: {
            openingBalance: 1000,
            earned: 100,
            redeemed: 0,
            expired: 0,
            closingBalance: 1100,
            expiringNext: 200,
            expiringNextDate: farDate,
          },
        }),
      );

      const result = useCreditCardStore.getState().getRewardPointsAnalysis();
      expect(result.expiringSoon).toHaveLength(0);
    });

    it('retains the card with an unknown balance when reward points data is absent', () => {
      useCreditCardStore.getState().addStatement(makeStatement());
      const result = useCreditCardStore.getState().getRewardPointsAnalysis();
      expect(result.totalPointsAllCards).toBeNull();
      expect(result.byCard).toHaveLength(1);
      expect(result.byCard[0].currentBalance).toBeNull();
    });

    it('sorts expiringSoon ascending by expiry date across multiple cards', () => {
      const soonDate1 = new Date();
      soonDate1.setDate(soonDate1.getDate() + 60);

      const soonDate2 = new Date();
      soonDate2.setDate(soonDate2.getDate() + 15); // expires sooner

      useCreditCardStore.getState().addStatements([
        makeStatement({
          cardIssuer: 'HDFC',
          cardLastFour: '1111',
          rewardPoints: {
            openingBalance: 500,
            earned: 100,
            redeemed: 0,
            expired: 0,
            closingBalance: 600,
            expiringNext: 50,
            expiringNextDate: soonDate1,
          },
        }),
        makeStatement({
          cardIssuer: 'SBI',
          cardLastFour: '2222',
          rewardPoints: {
            openingBalance: 800,
            earned: 200,
            redeemed: 0,
            expired: 0,
            closingBalance: 1000,
            expiringNext: 100,
            expiringNextDate: soonDate2,
          },
        }),
      ]);

      const result = useCreditCardStore.getState().getRewardPointsAnalysis();
      expect(result.expiringSoon).toHaveLength(2);
      // Sorted ascending by expiry: SBI (15 days) first, HDFC (60 days) second
      expect(result.expiringSoon[0].cardIssuer).toBe('SBI');
      expect(result.expiringSoon[0].points).toBe(100);
      expect(result.expiringSoon[1].cardIssuer).toBe('HDFC');
      expect(result.expiringSoon[1].points).toBe(50);
    });
  });

  describe('createCreditCardStatement', () => {
    it('generates a UUID id and merges provided data', () => {
      const data = {
        fileName: 'stmt.pdf',
        parseDate: new Date('2024-06-01'),
        cardLastFour: '5678',
        cardIssuer: 'SBI',
        statementPeriod: { start: new Date('2024-05-01'), end: new Date('2024-05-31') },
        statementDate: new Date('2024-06-01'),
        paymentDueDate: new Date('2024-06-20'),
        totalDue: 30000,
        minimumDue: 1500,
        creditLimit: 100000,
        availableCredit: 70000,
        previousBalance: 25000,
        paymentsReceived: 25000,
        purchasesAndCharges: 30000,
        interestCharged: 0,
        lateFee: 0,
        isPaid: false,
      };

      const stmt = createCreditCardStatement(data);

      // Must have a generated id that is a valid UUID format
      expect(stmt.id).toBeDefined();
      expect(typeof stmt.id).toBe('string');
      expect(stmt.id.length).toBeGreaterThan(0);
      // UUID v4 format: 8-4-4-4-12 hex chars
      expect(stmt.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

      // All provided fields are preserved
      expect(stmt.cardIssuer).toBe('SBI');
      expect(stmt.cardLastFour).toBe('5678');
      expect(stmt.totalDue).toBe(30000);
      expect(stmt.minimumDue).toBe(1500);
      expect(stmt.creditLimit).toBe(100000);
      expect(stmt.parseDate).toEqual(new Date('2024-06-01'));
    });

    it('generates unique ids for each call', () => {
      const base = {
        fileName: 'stmt.pdf',
        parseDate: new Date('2024-06-01'),
        cardLastFour: '1234',
        cardIssuer: 'HDFC',
        statementPeriod: { start: new Date('2024-05-01'), end: new Date('2024-05-31') },
        statementDate: new Date('2024-06-01'),
        paymentDueDate: new Date('2024-06-20'),
        totalDue: 50000,
        minimumDue: 2500,
        creditLimit: 200000,
        availableCredit: 150000,
        previousBalance: 45000,
        paymentsReceived: 45000,
        purchasesAndCharges: 50000,
        interestCharged: 0,
        lateFee: 0,
        isPaid: false,
      };

      const s1 = createCreditCardStatement(base);
      const s2 = createCreditCardStatement(base);
      expect(s1.id).not.toBe(s2.id);
    });
  });

  describe('getCardComparison', () => {
    it('reconciles signed spending across known, transaction-only and unknown cards without counting payments', () => {
      useCreditCardStore.getState().addStatement(makeStatement({ totalDue: 5000, creditLimit: 10000 }));
      const purchase = (amount: number, subtype = 'purchase', category = 'shopping', type: 'debit' | 'credit' = 'debit') =>
        makeTransaction({ amount, transactionSubType: subtype, category: new Category(category, category, true), type,
          sourceType: SourceType.CreditCard, date: new Date(2024, 4, 10) }).cloneWith({ cardIssuer: 'HDFC', cardLastFour: '1234' });
      const rows = [purchase(1000), purchase(100, 'charge', 'fees'), purchase(200, 'refund', 'shopping', 'credit'),
        purchase(50, 'rewards', 'cashback', 'credit'), purchase(900, 'debt', 'cc_bill_payment', 'credit'),
        purchase(400, 'self_transfer', 'self_transfer'), purchase(40, 'adjustment', 'other'),
        purchase(90, 'investment', 'investment'), purchase(999).cloneWith({ date: '2024-04-30' }),
        purchase(60, 'refund', 'shopping', 'credit').cloneWith({ cardIssuer: 'Other issuer', cardLastFour: '9876' }),
        purchase(80).cloneWith({ cardIssuer: undefined, cardLastFour: undefined }),
        makeTransaction({ amount: 777, transactionSubType: 'purchase', sourceType: SourceType.Bank, date: new Date(2024, 4, 10) })];
      const before = rows.map(transaction => transaction.amount);
      const result = useCreditCardStore.getState().getCardComparison(rows, new Date(2024, 4, 1), new Date(2024, 4, 31, 23, 59, 59, 999));
      expect(result).toHaveLength(3);
      expect(result.find(card => card.cardLastFour === '1234')).toMatchObject({ totalSpend: 850, cashback: 50,
        transactionCount: 4, categoryBreakdown: { shopping: 800, fees: 100 }, utilization: 0.5 });
      expect(result.find(card => card.cardLastFour === '9876')).toMatchObject({ totalSpend: -60, cashback: 0,
        transactionCount: 1, categoryBreakdown: { shopping: -60 }, utilization: null, utilizationDate: { date: null, basis: null } });
      expect(result.find(card => card.cardLabel === 'Unknown card')).toMatchObject({ totalSpend: 80, transactionCount: 1, utilization: null });
      expect(result.reduce((sum, card) => sum + card.totalSpend, 0)).toBe(870);
      expect(rows.map(transaction => transaction.amount)).toEqual(before);
      expect(useCreditCardStore.getState().getCardComparison([...rows].reverse(), new Date(2024, 4, 1), new Date(2024, 4, 31, 23, 59, 59, 999))).toEqual(result);
    });

    it('keeps the latest snapshot and its actual date independently of the spending period', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ id: 'newer', statementDate: new Date(2025, 10, 2), totalDue: 1000, creditLimit: 10000 }),
        makeStatement({ id: 'older', statementDate: new Date(2024, 4, 2), totalDue: 9000, creditLimit: 10000 }),
      ]);
      const snapshot = useCreditCardStore.getState().getCardComparison([], new Date(2024, 4, 1), new Date(2024, 4, 31))[0];
      expect(snapshot).toMatchObject({ totalSpend: 0, transactionCount: 0, utilization: 0.1,
        utilizationDate: { date: new Date(2025, 10, 2), basis: 'statement_date' } });
      useCreditCardStore.setState({ statements: [makeStatement({ statementDate: null,
        statementPeriod: { start: null, end: new Date(2025, 10, 1) }, totalDue: null })] });
      expect(useCreditCardStore.getState().getCardComparison([], new Date(2024, 4, 1), new Date(2024, 4, 31))[0])
        .toMatchObject({ utilization: null, utilizationDate: { date: new Date(2025, 10, 1), basis: 'period_end' }, utilizationNote: 'Amount due missing' });
    });

    it('retains cancelled category totals and zero-value spending counts, and rejects invalid periods', () => {
      const rows = [makeTransaction({ amount: 100, transactionSubType: 'purchase', sourceType: SourceType.CreditCard, date: new Date(2024, 4, 1) }),
        makeTransaction({ amount: 100, type: 'credit', transactionSubType: 'refund', sourceType: SourceType.CreditCard, date: new Date(2024, 4, 31, 23, 59, 59, 999) }),
        makeTransaction({ amount: 0, transactionSubType: 'purchase', sourceType: SourceType.CreditCard, date: new Date(2024, 4, 10) })];
      const result = useCreditCardStore.getState().getCardComparison(rows, new Date(2024, 4, 1), new Date(2024, 4, 31, 23, 59, 59, 999));
      expect(result[0]).toMatchObject({ totalSpend: 0, transactionCount: 3, categoryBreakdown: { shopping: 0 } });
      expect(() => useCreditCardStore.getState().getCardComparison(rows, new Date('invalid'), new Date())).toThrow('valid ordered period');
      expect(() => useCreditCardStore.getState().getCardComparison(rows, new Date(2025, 1, 1), new Date(2024, 1, 1))).toThrow('valid ordered period');
    });

    it('filters transactions by period and groups by card with category breakdown', () => {
      useCreditCardStore.getState().addStatement(
        makeStatement({ cardIssuer: 'HDFC', cardLastFour: '1234', totalDue: 10000, creditLimit: 200000 }),
      );

      // Create credit card transactions within the period
      const periodStart = new Date('2024-05-01');
      const periodEnd = new Date('2024-05-31');

      const txnIn1 = makeTransaction({ id: 'cc-1', amount: 5000, date: new Date('2024-05-10') });
      Object.defineProperty(txnIn1, 'sourceType', { value: SourceType.CreditCard, writable: true });
      Object.defineProperty(txnIn1, 'cardIssuer', { value: 'HDFC', writable: true });
      Object.defineProperty(txnIn1, 'cardLastFour', { value: '1234', writable: true });
      txnIn1.category = new Category('dining', 'dining', true);

      const txnIn2 = makeTransaction({ id: 'cc-2', amount: 3000, date: new Date('2024-05-20') });
      Object.defineProperty(txnIn2, 'sourceType', { value: SourceType.CreditCard, writable: true });
      Object.defineProperty(txnIn2, 'cardIssuer', { value: 'HDFC', writable: true });
      Object.defineProperty(txnIn2, 'cardLastFour', { value: '1234', writable: true });
      txnIn2.category = new Category('groceries', 'groceries', true);

      // Transaction outside period — should be excluded
      const txnOut = makeTransaction({ id: 'cc-3', amount: 9999, date: new Date('2024-04-15') });
      Object.defineProperty(txnOut, 'sourceType', { value: SourceType.CreditCard, writable: true });
      Object.defineProperty(txnOut, 'cardIssuer', { value: 'HDFC', writable: true });
      Object.defineProperty(txnOut, 'cardLastFour', { value: '1234', writable: true });

      // Bank transaction in period — should be excluded (sourceType !== credit_card)
      const txnBank = makeTransaction({ id: 'cc-4', amount: 7777, date: new Date('2024-05-15') });

      const result = useCreditCardStore.getState().getCardComparison(
        [txnIn1, txnIn2, txnOut, txnBank],
        periodStart,
        periodEnd,
      );

      expect(result).toHaveLength(1);
      expect(result[0].cardIssuer).toBe('HDFC');
      expect(result[0].cardLastFour).toBe('1234');
      expect(result[0].totalSpend).toBe(8000); // 5000 + 3000
      expect(result[0].transactionCount).toBe(2);
      expect(result[0].categoryBreakdown).toEqual({
        dining: 5000,
        groceries: 3000,
      });
    });

    it('returns empty array when no cards exist', () => {
      const result = useCreditCardStore.getState().getCardComparison([], new Date(), new Date());
      expect(result).toHaveLength(0);
    });

    it('sorts multi-card results descending by totalSpend', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ cardIssuer: 'HDFC', cardLastFour: '1111', creditLimit: 200000 }),
        makeStatement({ cardIssuer: 'SBI', cardLastFour: '2222', creditLimit: 100000 }),
      ]);

      const periodStart = new Date('2024-05-01');
      const periodEnd = new Date('2024-05-31');

      // SBI card has MORE spend (added first — should sort to index 0)
      const txn1 = makeTransaction({ id: 'cc-sbi', amount: 15000, date: new Date('2024-05-10') });
      Object.defineProperty(txn1, 'sourceType', { value: SourceType.CreditCard, writable: true });
      Object.defineProperty(txn1, 'cardIssuer', { value: 'SBI', writable: true });
      Object.defineProperty(txn1, 'cardLastFour', { value: '2222', writable: true });

      // HDFC card has LESS spend
      const txn2 = makeTransaction({ id: 'cc-hdfc', amount: 5000, date: new Date('2024-05-15') });
      Object.defineProperty(txn2, 'sourceType', { value: SourceType.CreditCard, writable: true });
      Object.defineProperty(txn2, 'cardIssuer', { value: 'HDFC', writable: true });
      Object.defineProperty(txn2, 'cardLastFour', { value: '1111', writable: true });

      const result = useCreditCardStore.getState().getCardComparison(
        [txn1, txn2],
        periodStart,
        periodEnd,
      );

      expect(result).toHaveLength(2);
      // Descending by totalSpend: SBI (15000) first, HDFC (5000) second
      expect(result[0].cardIssuer).toBe('SBI');
      expect(result[0].totalSpend).toBe(15000);
      expect(result[1].cardIssuer).toBe('HDFC');
      expect(result[1].totalSpend).toBe(5000);
    });
  });

  describe('getUnpaidStatements', () => {
    it('filters unpaid statements and sorts by paymentDueDate ascending', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ id: 's1', isPaid: true, paidDate: new Date(), paymentDueDate: new Date('2024-07-01') }),
        makeStatement({ id: 's2', isPaid: false, paymentDueDate: new Date('2029-08-01') }),
        makeStatement({ id: 's3', isPaid: false, paymentDueDate: new Date('2029-06-01') }),
      ]);

      const result = useCreditCardStore.getState().getUnpaidStatements();
      expect(result).toHaveLength(2);
      expect(result[0].id).toBe('s3'); // earliest due date first
      expect(result[1].id).toBe('s2');
    });

    it('returns empty array when all are paid', () => {
      useCreditCardStore.getState().addStatement(
        makeStatement({ isPaid: true, paidDate: new Date() }),
      );
      expect(useCreditCardStore.getState().getUnpaidStatements()).toHaveLength(0);
    });
  });

  describe('getCardComparison edge cases', () => {
    it('retains a transaction-only card with unknown utilization alongside a statement-only card', () => {
      useCreditCardStore.getState().addStatements([
        makeStatement({ cardIssuer: 'HDFC', cardLastFour: '1234', creditLimit: 200000 }),
      ]);

      // Transactions from a different card — utilization perCard map won't have this card
      const periodStart = new Date('2024-05-01');
      const periodEnd = new Date('2024-05-31');

      // Use a different card in transactions to not match the statement card
      const txn = makeTransaction({ id: 'cc-other', amount: 5000, date: new Date('2024-05-10') });
      Object.defineProperty(txn, 'sourceType', { value: SourceType.CreditCard, writable: true });
      Object.defineProperty(txn, 'cardIssuer', { value: 'HDFC', writable: true });
      Object.defineProperty(txn, 'cardLastFour', { value: '1234', writable: true });

      // Clear statements and add one with zero totalDue to get 0 utilization
      useCreditCardStore.getState().clearStatements();
      useCreditCardStore.getState().addStatement(
        makeStatement({ cardIssuer: 'HDFC', cardLastFour: '9999', totalDue: 0, creditLimit: 200000 }),
      );

      const result = useCreditCardStore.getState().getCardComparison([txn], periodStart, periodEnd);
      expect(result).toHaveLength(2);
      expect(result.find(card => card.cardLastFour === '1234')).toMatchObject({ totalSpend: 5000, utilization: null });
      expect(result.find(card => card.cardLastFour === '9999')).toMatchObject({ transactionCount: 0, utilization: 0 });
    });

    it('retains transactions saved with an uncategorized category', () => {
      useCreditCardStore.getState().addStatement(
        makeStatement({ cardIssuer: 'HDFC', cardLastFour: '1234', creditLimit: 200000 }),
      );

      const periodStart = new Date('2024-05-01');
      const periodEnd = new Date('2024-05-31');

      const txn = makeTransaction({ id: 'cc-nocat', amount: 5000, date: new Date('2024-05-10') });
      Object.defineProperty(txn, 'sourceType', { value: SourceType.CreditCard, writable: true });
      Object.defineProperty(txn, 'cardIssuer', { value: 'HDFC', writable: true });
      Object.defineProperty(txn, 'cardLastFour', { value: '1234', writable: true });
      txn.category = new Category('uncategorized', 'Uncategorized', true);

      const result = useCreditCardStore.getState().getCardComparison([txn], periodStart, periodEnd);
      expect(result[0].categoryBreakdown).toEqual({ uncategorized: 5000 });
    });
  });

  describe('getUnpaidStatements all due dates', () => {
    it('includes statements with past due dates', () => {
      useCreditCardStore.getState().addStatement(
        makeStatement({ id: 's-past', isPaid: false, paymentDueDate: new Date('2020-01-01') }),
      );

      const result = useCreditCardStore.getState().getUnpaidStatements();
      expect(result).toHaveLength(1);
      // getUnpaidStatements returns statements as-is, no computed properties added
    });
  });

  describe('getCashbackAnalysis edge cases', () => {
    it('retains a reported zero cashback amount without producing a rate or ranking', () => {
      useCreditCardStore.getState().addStatement(
        makeStatement({ cashbackEarned: 0, purchasesAndCharges: 0 }),
      );

      const result = useCreditCardStore.getState().getCashbackAnalysis();
      expect(result.totalCashbackAllCards).toBe(0);
      expect(result.byCard[0].totalCashback).toBe(0);
      expect(result).not.toHaveProperty('bestCard');
      expect(result.byCard[0]).not.toHaveProperty('averageCashbackRate');
    });
  });

  describe('getRewardPointsAnalysis reported values without inferred rates', () => {
    it('retains reported points without calculating an earning rate', () => {
      useCreditCardStore.getState().addStatement(
        makeStatement({
          id: 's-rate',
          cardIssuer: 'HDFC',
          cardLastFour: '1234',
          purchasesAndCharges: 10000,
          rewardPoints: {
            openingBalance: 0,
            earned: 100,
            redeemed: 0,
            expired: 0,
            closingBalance: 100,
          },
        }),
      );

      const result = useCreditCardStore.getState().getRewardPointsAnalysis();
      expect(result.byCard).toHaveLength(1);
      expect(result.byCard[0].currentBalance).toBe(100);
      expect(result.byCard[0].totalEarned).toBe(100);
      expect(result.byCard[0]).not.toHaveProperty('earningRate');
      // Changing purchase volume cannot alter reported reward values or introduce a rate.
      useCreditCardStore.getState().updateStatement('s-rate', { purchasesAndCharges: 100000 });
      expect(useCreditCardStore.getState().getRewardPointsAnalysis()).toEqual(result);
    });

    it('retains points balances with zero purchases and zero earned points', () => {
      useCreditCardStore.getState().addStatement(
        makeStatement({
          id: 's-zero',
          cardIssuer: 'HDFC',
          cardLastFour: '1234',
          purchasesAndCharges: 0,
          rewardPoints: {
            openingBalance: 100,
            earned: 0,
            redeemed: 0,
            expired: 0,
            closingBalance: 100,
          },
        }),
      );

      const result = useCreditCardStore.getState().getRewardPointsAnalysis();
      expect(result.byCard).toHaveLength(1);
      expect(result.byCard[0].currentBalance).toBe(100);
      expect(result.byCard[0].totalEarned).toBe(0);
      expect(result.byCard[0]).not.toHaveProperty('earningRate');
    });
  });

  describe('persist rehydration', () => {
    it('Date fields survive JSON serialization/deserialization through merge', async () => {
      const stmt = makeStatement({
        id: 'rehydrate-1',
        parseDate: new Date('2024-06-01T10:00:00.000Z'),
        statementDate: new Date('2024-06-01T10:00:00.000Z'),
        paymentDueDate: new Date('2024-06-20T10:00:00.000Z'),
        statementPeriod: {
          start: new Date('2024-05-01T00:00:00.000Z'),
          end: new Date('2024-05-31T00:00:00.000Z'),
        },
        paidDate: new Date('2024-06-15T10:00:00.000Z'),
        rewardPoints: {
          openingBalance: 1000,
          earned: 100,
          redeemed: 0,
          expired: 0,
          closingBalance: 1100,
          expiringNext: 50,
          expiringNextDate: new Date('2024-12-01T00:00:00.000Z'),
        },
      });

      // Simulate what zustand persist does: serialize to JSON string in localStorage
      const serialized = JSON.stringify({
        state: { statements: [stmt] },
        version: 0,
      });
      localStorage.setItem('credit-card-storage', serialized);

      // Re-import the store module to trigger rehydration from localStorage
      // vitest modules are cached; use dynamic import with date query to bust cache
      const { useCreditCardStore: freshStore } = await import('@/lib/store/creditCardStore?' + Date.now());

      const hydrated = freshStore.getState().statements[0];
      expect(hydrated.parseDate).toBeInstanceOf(Date);
      expect(hydrated.parseDate.toISOString()).toBe('2024-06-01T10:00:00.000Z');
      expect(hydrated.statementDate).toBeInstanceOf(Date);
      expect(hydrated.paymentDueDate).toBeInstanceOf(Date);
      expect(hydrated.statementPeriod.start).toBeInstanceOf(Date);
      expect(hydrated.statementPeriod.end).toBeInstanceOf(Date);
      expect(hydrated.paidDate).toBeInstanceOf(Date);
      expect(hydrated.rewardPoints?.expiringNextDate).toBeInstanceOf(Date);

      // Clean up
      localStorage.removeItem('credit-card-storage');
    });

    it('defaults isPaid to false when absent from persisted data', async () => {
      const stmt = makeStatement({ id: 'rehydrate-nopaid' });
      // Remove isPaid from serialized data
      const raw = { ...stmt };
      delete (raw as Record<string, unknown>).isPaid;

      const serialized = JSON.stringify({
        state: { statements: [raw] },
        version: 0,
      });
      localStorage.setItem('credit-card-storage', serialized);

      const { useCreditCardStore: freshStore } = await import('@/lib/store/creditCardStore?' + Date.now());
      const hydrated = freshStore.getState().statements[0];

      expect(hydrated.isPaid).toBe(false);
      localStorage.removeItem('credit-card-storage');
    });

    it('rehydrates statement without paidDate when absent', async () => {
      const stmt = makeStatement({ id: 'rehydrate-nopaiddate' });
      const serialized = JSON.stringify({
        state: { statements: [stmt] },
        version: 0,
      });
      localStorage.setItem('credit-card-storage', serialized);

      const { useCreditCardStore: freshStore } = await import('@/lib/store/creditCardStore?' + Date.now());
      const hydrated = freshStore.getState().statements[0];

      expect(hydrated.paidDate).toBeUndefined();
      localStorage.removeItem('credit-card-storage');
    });

    it('handles statements with no rewardPoints', async () => {
      const stmt = makeStatement({ id: 'rehydrate-norewards' });
      const raw = { ...stmt };
      delete (raw as Record<string, unknown>).rewardPoints;

      const serialized = JSON.stringify({
        state: { statements: [raw] },
        version: 0,
      });
      localStorage.setItem('credit-card-storage', serialized);

      const { useCreditCardStore: freshStore } = await import('@/lib/store/creditCardStore?' + Date.now());
      const hydrated = freshStore.getState().statements[0];

      expect(hydrated.rewardPoints).toBeUndefined();
      localStorage.removeItem('credit-card-storage');
    });

    it('handles merge when persisted state has no statements array', async () => {
      const serialized = JSON.stringify({
        state: { isParsing: false },
        version: 0,
      });
      localStorage.setItem('credit-card-storage', serialized);

      const { useCreditCardStore: freshStore } = await import('@/lib/store/creditCardStore?' + Date.now());
      expect(freshStore.getState().statements).toEqual([]);
      localStorage.removeItem('credit-card-storage');
    });
  });
});
