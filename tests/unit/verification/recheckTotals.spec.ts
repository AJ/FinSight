import { describe, expect, it } from 'vitest';
import { makeTransaction } from '@tests/unit/factories';
import { verifyStatement, recheckStatementTotals, type StatementMeta } from '@/lib/verification/verificationEngine';
import { TransactionType } from '@/models/TransactionType';

const summary: StatementMeta = {
  kind: 'credit_card', previousBalance: 57651.49, paymentsReceived: 58074.14,
  purchasesAndCharges: 43172.99, totalDue: 42750,
};
const rows = [
  makeTransaction({ id: 'purchase', amount: 43108.13, type: 'debit', transactionSubType: 'purchase' }),
  makeTransaction({ id: 'fcy', amount: 64.86, type: 'debit', transactionSubType: 'bank_charge' }),
  makeTransaction({ id: 'payment', amount: 57651, type: 'credit', transactionSubType: 'debt' }),
  makeTransaction({ id: 'cashback', amount: 423.14, type: 'credit', transactionSubType: 'rewards' }),
];

describe('statement totals independent of classification', () => {
  it('matches combined activity without counting cashback twice but rejects the 34 paise balance gap', () => {
    const result = verifyStatement('', rows, summary);
    expect(result.reconciliation).toMatchObject({ passed: false, difference: 0.34, computed: 42750.34 });
    expect(result.ccAggregate?.transactionSums).toMatchObject({
      passed: true, statementDebits: 43172.99, statementPayments: 58074.14,
    });
    expect(result.ccAggregate?.transactionSums.statementFees).toBeUndefined();
  });

  it('does not change the verdict when the same debit is reclassified as charge or purchase', () => {
    for (const subtype of ['charge', 'purchase'] as const) {
      const changed = rows.map(t => t.id === 'fcy' ? t.cloneWith({ transactionSubType: subtype }) : t);
      const report = verifyStatement('', changed, summary);
      expect(report.ccAggregate?.transactionSums.passed).toBe(true);
      expect(report.reconciliation.passed).toBe(false);
    }
  });

  it('includes refunds in credits, irrespective of their category', () => {
    const changed = rows.map(t => t.id === 'cashback'
      ? t.cloneWith({ transactionSubType: 'refund', category: 'other' }) : t);
    expect(verifyStatement('', changed, summary).ccAggregate?.transactionSums.passed).toBe(true);
  });

  it('uses summary evidence to avoid double-counting separately printed overlapping finance charges', () => {
    const overlapping = { ...summary, totalDue: 42750.34, interestCharged: 64.86 };
    expect(verifyStatement('', rows, { ...overlapping, totalDue: 42750 }).ccAggregate?.transactionSums.statementDebits).toBeUndefined();
    expect(verifyStatement('', rows, overlapping).ccAggregate?.transactionSums.statementDebits).toBe(43172.99);
  });

  it('does not choose a debit-summary interpretation based on the rows it is checking', () => {
    const ambiguous: StatementMeta = { kind: 'credit_card', purchasesAndCharges: 100, interestCharged: 50 };
    for (const amount of [100, 150]) {
      const report = verifyStatement('', [makeTransaction({ amount })], ambiguous);
      expect(report.ccAggregate?.transactionSums.statementDebits).toBeUndefined();
      expect(report.ccAggregate?.transactionSums.comparisonIssue).toBeTruthy();
      expect(report.ccAggregate?.transactionSums.passed).toBe(false);
    }
  });

  it('rechecks edits and deletions without overwriting rows or claiming fresh source evidence', () => {
    const original = verifyStatement('', rows, summary);
    const wrong = rows.map(t => t.id === 'cashback' ? t.cloneWith({ type: TransactionType.Debit }) : t);
    expect(recheckStatementTotals(wrong, summary, original).ccAggregate?.transactionSums.passed).toBe(false);
    const fixed = recheckStatementTotals(rows, summary, original);
    expect(fixed.ccAggregate?.transactionSums.passed).toBe(true);
    expect(fixed.rejected).toEqual(original.rejected);
    expect(recheckStatementTotals(rows.slice(0, -1), summary, original).reconciliation.passed).toBe(false);
    expect(original.ccAggregate?.transactionSums.passed).toBe(true);
    expect(rows[3].type).toBe('credit');
  });

  it('rechecks bank balances with bank rather than card arithmetic', () => {
    const bank: StatementMeta = { kind: 'bank', openingBalance: 100, closingBalance: 120 };
    const credits = [makeTransaction({ amount: 20, type: 'credit' })];
    const report = verifyStatement('', credits, bank);
    expect(recheckStatementTotals(credits, bank, report).reconciliation.passed).toBe(true);
    expect(recheckStatementTotals([], bank, report).reconciliation.passed).toBe(false);
  });

  it('rechecks 10,000 rows without any source-text matching or model request', () => {
    const manyRows = Array.from({ length: 10000 }, (_, index) =>
      makeTransaction({ id: `row-${index}`, amount: 1, type: 'debit' }));
    const original = verifyStatement('', [], { kind: 'credit_card' });
    const result = recheckStatementTotals(manyRows, {
      kind: 'credit_card', previousBalance: 0, totalDue: 10000,
      purchasesAndCharges: 10000, paymentsReceived: 0,
    }, original);
    expect(result.ccAggregate?.transactionSums.passed).toBe(true);
    expect(result.reconciliation.passed).toBe(true);
    expect(result.verified).toEqual([]); // No invented source evidence for the new rows.
    expect(result.rejected).toEqual([]);
  });
});
