import { currencyScale, minorUnits } from '@/lib/currencyPrecision';
import type { VerificationReport } from './verificationEngine';

export function totalsAgree(actual: number, expected: number, currency = 'INR') {
  const scale = currencyScale(currency);
  return Number.isFinite(actual) && actual === expected && minorUnits(actual, scale) / scale === actual;
}

export function balanceExplanation(report: VerificationReport): string {
  switch (report.reconciliation.unavailableReason) {
    case 'currency':
      return 'Transactions have different billed currencies. Check the billed currency of each transaction.';
    case 'precision':
      return 'Some amounts have too many decimal places for the billed currency. Check transaction amounts and statement balances.';
    case 'missing':
      return report.ccAggregate ? 'The previous balance or total due is missing.' : 'The opening or closing balance is missing.';
    default:
      return 'There is insufficient information to verify the statement balance.';
  }
}

export type VerificationCheckStatus = 'matched' | 'mismatch' | 'unavailable';

const finite = (value: number | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value);

export function balanceCheckStatus(report: VerificationReport): VerificationCheckStatus {
  const check = report.ccAggregate?.statementTotals;
  const passed = check?.passed ?? report.reconciliation.passed;
  const computed = check ? check.computedTotalDue : report.reconciliation.computed;
  const expected = check ? check.statementTotalDue : report.reconciliation.fromStatement;
  // A saved report may have passed under the former tolerance policy.
  if (finite(computed) && finite(expected) && computed !== expected) return 'mismatch';
  if (passed) return 'matched';
  return finite(computed) && finite(expected) ? 'mismatch' : 'unavailable';
}

export function transactionCheckStatus(report: VerificationReport): VerificationCheckStatus | undefined {
  const check = report.ccAggregate?.transactionSums;
  if (!check) return undefined;
  // A known discrepancy must remain a failure even if the other total is missing.
  const debitTotal = check.statementDebits;
  const creditTotal = check.statementPayments;
  if ((finite(debitTotal) && !totalsAgree(check.totalDebits, debitTotal, check.currency))
      || (finite(creditTotal) && !totalsAgree(check.totalCredits, creditTotal, check.currency))) {
    return 'mismatch';
  }
  return check.passed ? 'matched' : 'unavailable';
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
