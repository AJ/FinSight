import { describe, expect, it } from 'vitest';
import { balanceCheckStatus, transactionCheckStatus, verificationChecks } from '@/lib/verification/verificationStatus';
import { verifyStatement, type VerificationReport } from '@/lib/verification/verificationEngine';
import { applyVerificationReviewReasons } from '@/lib/review/reviewReasons';
import { buildVerificationWarnings } from '@/lib/services/statementVerificationService';
import { SourceType } from '@/types';
import { makeTransaction } from '@tests/unit/factories';

const report = (reconciliation: VerificationReport['reconciliation']): VerificationReport => ({
  verified: [], rejected: [], duplicates: [], overallConfidence: 50, reconciliation,
});
const card = (): VerificationReport => ({
  ...report({ passed: false }),
  ccAggregate: {
    statementTotals: { passed: false },
    transactionSums: { passed: false, totalDebits: 100, totalCredits: 0, totalFees: 0,
      comparisonIssue: 'Insufficient statement totals' },
  },
});

describe('A-11 verification availability is separate from discrepancies', () => {
  it('treats absent bank evidence as unavailable, not a mismatch or success', () => {
    const r = report({ passed: false });
    expect(balanceCheckStatus(r)).toBe('unavailable');
    expect(verificationChecks(r)).toMatchObject({ failed: false, unavailable: true, passed: false });
    expect(buildVerificationWarnings('bank', r).join(' ')).toContain('unavailable');
    expect(buildVerificationWarnings('bank', r).join(' ')).not.toContain('difference of unknown');
  });
  it.each([0, -100])('recognizes a real mismatch against a statement value of %s', expected => {
    const r = report({ passed: false, computed: expected + 100, fromStatement: expected, difference: 100 });
    expect(verificationChecks(r).failed).toBe(true);
  });
  it('preserves successful old reports without detail fields', () => {
    expect(verificationChecks(report({ passed: true })).passed).toBe(true);
  });
  it('marks both unavailable card comparisons as warnings', () => {
    const r = card();
    expect(verificationChecks(r)).toMatchObject({ failed: false, unavailable: true, passed: false });
    expect(buildVerificationWarnings('credit_card', r).join(' ')).not.toContain('failed');
  });
  it('does not conceal a real card balance mismatch when transaction totals are unavailable', () => {
    const r = card();
    if (!r.ccAggregate) throw Error('Expected card fixture');
    r.ccAggregate.statementTotals = { passed: false, computedTotalDue: 100, statementTotalDue: 200 };
    expect(verificationChecks(r)).toMatchObject({ failed: true, unavailable: true });
    expect(buildVerificationWarnings('credit_card', r).join(' ')).toContain('statement totals do not fully reconcile');
  });
  it.each([100, 100.01, 109.99, 110])('reports every known debit discrepancy even without credits (%s)', totalDebits => {
    const r = card();
    if (!r.ccAggregate) throw Error('Expected card fixture');
    r.ccAggregate.transactionSums = { passed: false, totalDebits, totalCredits: 0, totalFees: 0,
      statementDebits: 100, comparisonIssue: 'Credit total missing' };
    expect(transactionCheckStatus(r)).toBe(totalDebits !== 100 ? 'mismatch' : 'unavailable');
  });
  it('does not conceal a known credit discrepancy because the debit total is missing', () => {
    const r = card();
    if (!r.ccAggregate) throw Error('Expected card fixture');
    r.ccAggregate.transactionSums.statementPayments = 100;
    expect(transactionCheckStatus(r)).toBe('mismatch');
  });
  it.each([SourceType.Bank, SourceType.CreditCard])('unresolved classification does not fail totals for %s', sourceType => {
    // Deliberately omit subtype input: the real model factory retains subtype_inferred.
    const row = makeTransaction({ sourceType });
    const meta = sourceType === SourceType.Bank
      ? { kind: 'bank' as const, openingBalance: 1000, closingBalance: 900 }
      : { kind: 'credit_card' as const, previousBalance: 1000, totalDue: 1100, purchasesAndCharges: 100, paymentsReceived: 0 };
    const r = verifyStatement('2024-01-15 Test Transaction 100 debit', [row], meta);
    expect(verificationChecks(r)).toMatchObject({ failed: false, passed: true });
    expect(applyVerificationReviewReasons([row], r)[0].reviewReasons).toContain('subtype_inferred');
  });
});

describe('saved report compatibility', () => {
  it.each([0, 95])('uses the bank balance when the report lacks card comparisons regardless of confidence %s', overallConfidence => {
    for (const passed of [false, true]) {
      const old = { ...report({ passed }), overallConfidence };
      expect(verificationChecks(old)).toMatchObject({ passed, transactions: undefined });
    }
  });
  it('uses both card results instead of the fallback bank field or score', () => {
    const old = card();
    if (!old.ccAggregate) throw Error('Expected card fixture');
    old.overallConfidence = 0;
    old.ccAggregate.statementTotals = { passed: true };
    old.ccAggregate.transactionSums = { passed: true, totalDebits: 100, totalCredits: 0, totalFees: 0 };
    expect(verificationChecks(old).passed).toBe(true);
    old.overallConfidence = 100;
    old.ccAggregate.statementTotals = { passed: false, computedTotalDue: 100, statementTotalDue: 110 };
    expect(verificationChecks(old).failed).toBe(true);
  });
  it('reassesses numerical evidence even if an older report accepted a difference', () => {
    expect(balanceCheckStatus(report({ passed: true, computed: 100, fromStatement: 100.01 }))).toBe('mismatch');
    const old = card();
    if (!old.ccAggregate) throw Error('Expected card fixture');
    old.ccAggregate.transactionSums = { passed: true, totalDebits: 100, statementDebits: 100.01, totalCredits: 0, totalFees: 0 };
    expect(transactionCheckStatus(old)).toBe('mismatch');
  });
});
