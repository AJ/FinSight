import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { VerificationSummary } from '@/components/upload/VerificationSummary';
import type { VerificationReport } from '@/lib/verification/verificationEngine';
import { countReviewReasons, type ReviewReason } from '@/lib/review/reviewReasons';
import { verifyStatement } from '@/lib/verification/verificationEngine';
import { makeTransaction } from '@tests/unit/factories';

const currency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const report: VerificationReport = {
  verified: [], rejected: [], duplicates: [], overallConfidence: 100,
  reconciliation: { passed: true, computed: 100, fromStatement: 100 },
};
afterEach(cleanup);

describe('verification summary status and recheck control', () => {
  it('drops dismissed transaction warnings while retaining the original mismatch and source evidence', () => {
    const row = makeTransaction({ date: '2025-07-16', description: 'Example merchant', amount: 100, sourceLine: 1 });
    const snapshot = verifyStatement('15/07/2025 Example merchant 100.00', [row],
      { kind: 'bank', openingBalance: 200, closingBalance: 150 });
    expect(snapshot.rejected[0].verification.dateCheck).toBe('unconfirmed');
    const { rerender } = render(<VerificationSummary report={snapshot} currency={currency} flaggedCount={1}
      reasonCounts={[{ reason: 'date_unchecked', count: 1 }]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Verification Failed' }));
    expect(screen.getByText('Date could not be verified')).toBeTruthy();
    rerender(<VerificationSummary report={snapshot} currency={currency} flaggedCount={0} />);
    expect(screen.getByRole('button', { name: 'Verification Failed' })).toBeTruthy();
    expect(screen.queryByText('Flagged Transactions')).toBeNull();
    expect(screen.queryByText('Dates the app could not verify')).toBeNull();
    expect(screen.queryByText('Date check')).toBeNull();
  });

  it('keeps all flag reasons and the broad filter inside the panel without a duplicate date notice', () => {
    const show = vi.fn();
    render(<VerificationSummary report={report} currency={currency} flaggedCount={3}
      reasonCounts={[{ reason: 'date_interpretation_uncertain', count: 1 }]} onToggleFlagged={show} />);
    fireEvent.click(screen.getByRole('button', { name: 'Verification Warnings' }));
    const panel = screen.getByRole('region', { name: 'Statement verification' });
    expect(panel.contains(screen.getByText('Date interpretation uncertain'))).toBe(true);
    expect(screen.getByText('A transaction may have multiple flags.')).toBeTruthy();
    expect(screen.queryByText(/Totals match\. Review the flagged transactions/)).toBeNull();
    expect(screen.queryByText('Date check')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Hide notice' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Show all reasons/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show flagged transactions' }));
    expect(show).toHaveBeenCalledTimes(1);
  });

  it('states how many flagged transactions block import without counting reasons twice', () => {
    const { rerender } = render(<VerificationSummary report={report} currency={currency} flaggedCount={3}
      blockedCount={2} reasonCounts={[{ reason: 'classification_unresolved', count: 2 }, { reason: 'subtype_inferred', count: 2 }]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Verification Warnings' }));
    expect(screen.getByText('2 of these transactions require correction before import.')).toBeTruthy();

    rerender(<VerificationSummary report={report} currency={currency} flaggedCount={3} blockedCount={1} />);
    expect(screen.getByText('1 of these transactions requires correction before import.')).toBeTruthy();

    rerender(<VerificationSummary report={report} currency={currency} flaggedCount={3} blockedCount={0} />);
    expect(screen.queryByText(/of these transactions require/)).toBeNull();
    expect(screen.getByText('Flagged Transactions')).toBeTruthy();
  });

  it('reflects the table filter in the panel button and offers the reverse action', () => {
    const toggle = vi.fn();
    const { rerender } = render(<VerificationSummary report={report} currency={currency} flaggedCount={1}
      showFlaggedOnly={false} onToggleFlagged={toggle} />);
    fireEvent.click(screen.getByRole('button', { name: 'Verification Warnings' }));
    const showFlagged = screen.getByRole('button', { name: 'Show flagged transactions' });
    expect(showFlagged.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(showFlagged);
    expect(toggle).toHaveBeenCalledTimes(1);

    rerender(<VerificationSummary report={report} currency={currency} flaggedCount={1}
      showFlaggedOnly onToggleFlagged={toggle} />);
    const showAll = screen.getByRole('button', { name: 'Show all transactions' });
    expect(showAll.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(showAll);
    expect(toggle).toHaveBeenCalledTimes(2);
  });

  it('shows the three most frequent reasons then expands/collapses the complete list', () => {
    const reasons: ReviewReason[] = ['low_confidence', 'date_interpretation_uncertain', 'fingerprint_collision', 'subtype_inferred'];
    const counts = countReviewReasons([
      { reviewReasons: reasons }, { reviewReasons: reasons.slice(0, 3) },
      { reviewReasons: reasons.slice(0, 2) }, { reviewReasons: reasons.slice(0, 1) },
    ]);
    render(<VerificationSummary report={report} currency={currency} flaggedCount={4} reasonCounts={counts} />);
    fireEvent.click(screen.getByRole('button', { name: 'Verification Warnings' }));
    expect(screen.getByText('Low confidence')).toBeTruthy();
    expect(screen.getByText('Date interpretation uncertain')).toBeTruthy();
    expect(screen.getByText('Possible duplicate')).toBeTruthy();
    expect(screen.queryByText('Subtype not confirmed')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show all reasons (4)' }));
    expect(screen.getByText('Subtype not confirmed')).toBeTruthy();
    expect(screen.getByText('Correction required')).toBeTruthy();
    expect(screen.getByText('A transaction may have multiple flags.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(screen.queryByText('Subtype not confirmed')).toBeNull();
  });

  it('shows date advisories without claiming verification success when no report exists', () => {
    render(<VerificationSummary currency={currency} flaggedCount={1}
      reasonCounts={[{ reason: 'date_interpretation_uncertain', count: 1 }]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Verification Warnings' }));
    expect(screen.getByText('Source verification is unavailable for this review.')).toBeTruthy();
    expect(screen.queryByText('Totals match the statement summary.')).toBeNull();
  });

  it.each([
    { balancePassed: true, expected: ['transactions', 'review', 'balance'] },
    { balancePassed: false, expected: ['balance', 'transactions', 'review'] },
  ])('orders complete check groups by severity (balance passed: $balancePassed)', ({ balancePassed, expected }) => {
    render(<VerificationSummary currency={currency} flaggedCount={2} report={{ ...report,
      ccAggregate: { statementTotals: { passed: balancePassed, computedTotalDue: balancePassed ? 1000 : 900, statementTotalDue: 1000 },
        transactionSums: { passed: false, totalDebits: 100, statementDebits: 200, totalCredits: 0, totalFees: 0 } } }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Verification Failed' }));
    expect([...screen.getByRole('region', { name: 'Statement verification' }).querySelectorAll('[data-verification-section]')]
      .map(section => section.getAttribute('data-verification-section'))).toEqual(expected);
  });
  it('shows a green success icon rather than an amber warning for a clean pass', () => {
    render(<VerificationSummary report={report} currency={currency} flaggedCount={0} onRecheckTotals={vi.fn()} />);
    const header = screen.getByRole('button', { name: 'Verification Passed' });
    expect(header.querySelector('.lucide-circle-check')).not.toBeNull();
    expect(header.querySelector('.text-green-500')).not.toBeNull();
    expect(header.querySelector('.text-amber-500')).toBeNull();
  });

  it('retains the amber warning when totals pass but rows need review', () => {
    render(<VerificationSummary report={report} currency={currency} flaggedCount={1} onRecheckTotals={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Verification Warnings' }).querySelector('.text-amber-500')).not.toBeNull();
  });

  it('retains the red failure icon for a failed balance check', () => {
    render(<VerificationSummary report={{ ...report, reconciliation: { passed: false, computed: 900, fromStatement: 1000, difference: 100 } }}
      currency={currency} flaggedCount={0} onRecheckTotals={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Verification Failed' }).querySelector('.text-red-500')).not.toBeNull();
  });

  it('provides an icon-only recheck button without triggering the expansion control', () => {
    const recheck = vi.fn();
    render(<VerificationSummary report={report} currency={currency} flaggedCount={0} onRecheckTotals={recheck} />);
    const button = screen.getByRole('button', { name: 'Recheck totals' });
    expect(button.textContent).toBe('');
    expect(button.querySelector('svg')).not.toBeNull();
    expect(button.hasAttribute('title')).toBe(false); // Uses the shared React tooltip.
    fireEvent.click(button);
    expect(recheck).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Verification Passed' }).getAttribute('aria-expanded')).toBe('false');
  });

  it('shows the React tooltip on keyboard focus', async () => {
    const user = userEvent.setup();
    render(<VerificationSummary report={report} currency={currency} flaggedCount={0} onRecheckTotals={vi.fn()} />);
    await user.tab();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Recheck totals' }));
    expect((await screen.findByRole('tooltip')).textContent).toBe('Recheck totals');
  });
});

it('A-11 warns instead of failing when bank balance verification is unavailable', () => {
  render(<VerificationSummary report={{ ...report, reconciliation: { passed: false } }}
    currency={currency} flaggedCount={2} onRecheckTotals={vi.fn()} />);
  expect(screen.queryByRole('button', { name: 'Verification Failed' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Verification Warnings' }).querySelector('.text-amber-500')).not.toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Verification Warnings' }));
  expect(screen.getByText(/Balance not verified/)).toBeTruthy();
});

it('A-11 warns for insufficient card data even when rows require classification', () => {
  const insufficient: VerificationReport = { ...report, reconciliation: { passed: false },
    ccAggregate: { statementTotals: { passed: false },
      transactionSums: { passed: false, totalDebits: 100, totalCredits: 0, totalFees: 0,
        comparisonIssue: 'Summary totals are missing' } } };
  render(<VerificationSummary report={insufficient} currency={currency} flaggedCount={3} />);
  fireEvent.click(screen.getByRole('button', { name: 'Verification Warnings' }));
  expect(screen.queryByText('Verification Failed')).toBeNull();
  expect(screen.getAllByText('Not verified')).toHaveLength(2);
  expect(screen.getByText('3').className).toContain('text-amber-500');
});

it('A-11 keeps an actual mismatch red even when another check lacks data', () => {
  const partial: VerificationReport = { ...report, reconciliation: { passed: false },
    ccAggregate: { statementTotals: { passed: false, computedTotalDue: 900, statementTotalDue: 1000 },
      transactionSums: { passed: false, totalDebits: 100, totalCredits: 0, totalFees: 0,
        comparisonIssue: 'Summary totals are missing' } } };
  render(<VerificationSummary report={partial} currency={currency} flaggedCount={2} />);
  expect(screen.getByRole('button', { name: 'Verification Failed' }).querySelector('.text-red-500')).not.toBeNull();
});

it('reports one explanation when a comparison cannot be made', () => {
  const partial = verifyStatement('', [makeTransaction()], { kind: 'credit_card', previousBalance: 0, totalDue: 100 });
  render(<VerificationSummary report={partial} currency={currency} flaggedCount={0} />);
  fireEvent.click(screen.getByRole('button', { name: 'Verification Warnings' }));
  expect(screen.getAllByText(/statement summary does not provide both debit and credit totals/i)).toHaveLength(1);
  expect(screen.queryByText(/not provide enough comparable totals/i)).toBeNull();
});

it('keeps a numeric mismatch visible during incomplete extraction', () => {
  const failed = verifyStatement('', [makeTransaction()], { kind: 'bank', openingBalance: 0, closingBalance: 0 });
  render(<VerificationSummary report={failed} extractionIncomplete currency={currency} flaggedCount={0} />);
  fireEvent.click(screen.getByRole('button', { name: 'Verification Failed' }));
  expect(screen.getByText(/only the recovered transactions/)).toBeTruthy();
  expect(screen.getByText('Difference of ₹100')).toBeTruthy();
});

it('hides a clean comparison without a recheck action but keeps incomplete results visible', () => {
  const { rerender } = render(<VerificationSummary report={report} currency={currency} flaggedCount={0} />);
  expect(screen.queryByRole('region')).toBeNull();
  rerender(<VerificationSummary report={report} currency={currency} flaggedCount={0} extractionIncomplete />);
  expect(screen.getByRole('button', { name: 'Verification Warnings' })).toBeTruthy();
});
