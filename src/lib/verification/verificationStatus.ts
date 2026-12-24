import { currencyScale, minorUnits } from '@/lib/currencyPrecision';
import type { VerificationReport } from './verificationEngine';

// Shared with aggregate verification so presentation never uses a different cutoff.
export const TRANSACTION_TOTAL_TOLERANCE = 10;
export function totalsAgree(actual: number, expected: number, currency = 'INR') {
  const scale = currencyScale(currency);
  return Math.abs(minorUnits(actual, scale) - minorUnits(expected, scale)) < TRANSACTION_TOTAL_TOLERANCE * scale;
}

export type VerificationCheckStatus = 'matched' | 'mismatch' | 'unavailable';

const finite = (value: number | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value);

export function balanceCheckStatus(report: VerificationReport): VerificationCheckStatus {
  const check = report.ccAggregate?.statementTotals;
  const passed = check?.passed ?? report.reconciliation.passed;
  // Preserve compatibility with older successful reports without numerical details.
  if (passed) return 'matched';
  const computed = check ? check.computedTotalDue : report.reconciliation.computed;
  const expected = check ? check.statementTotalDue : report.reconciliation.fromStatement;
  return finite(computed) && finite(expected) ? 'mismatch' : 'unavailable';
}

export function transactionCheckStatus(report: VerificationReport): VerificationCheckStatus | undefined {
  const check = report.ccAggregate?.transactionSums;
  if (!check) return undefined;
  if (check.passed) return 'matched';
  // A known discrepancy must remain a failure even if the other total is missing.
  const debitTotal = check.statementDebits;
  const creditTotal = check.statementPayments;
  if ((finite(debitTotal) && !totalsAgree(check.totalDebits, debitTotal, check.currency))
      || (finite(creditTotal) && !totalsAgree(check.totalCredits, creditTotal, check.currency))) {
    return 'mismatch';
  }
  return 'unavailable';
}

export function verificationChecks(report: VerificationReport) {
  const balance = balanceCheckStatus(report);
  const transactions = transactionCheckStatus(report);
  const statuses = [balance, ...(transactions ? [transactions] : [])];
  return {
    balance,
    transactions,
    failed: statuses.includes('mismatch'),
    unavailable: statuses.includes('unavailable'),
    passed: statuses.every(status => status === 'matched'),
  };
}
