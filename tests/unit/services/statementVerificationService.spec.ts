import { describe, it, expect } from 'vitest';

import { attachVerificationToExtractionBundle } from '@/lib/services/statementVerificationService';
import type { ExtractionBundle } from '@/lib/parsers/contracts';
import { SourceType } from '@/models/SourceType';
import { makeTransaction } from '@tests/unit/factories';
import type { BankVerificationInputs, CreditCardVerificationInputs } from '@/lib/parsers/contracts';

// ── Helpers ────────────────────────────────────────────────────────────────────

function makeBundle(overrides: Partial<ExtractionBundle> = {}): ExtractionBundle {
  return {
    transactions: overrides.verificationInputs?.transactions ?? [makeTransaction()],
    currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
    format: 'pdf',
    fileName: 'test.pdf',
    parseDate: new Date(),
    statementType: overrides.verificationInputs?.kind ?? null,
    warnings: ['existing warning'],
    errors: [],
    parsingErrors: [],
    ...overrides,
  };
}

// Raw text containing the default makeTransaction() details for successful matching
const rawTextWithTxDetails = '2024-01-15 Test Transaction 100 debit';

function bankVerificationInputs(overrides: Partial<BankVerificationInputs> = {}): BankVerificationInputs {
  return {
    kind: 'bank',
    rawText: rawTextWithTxDetails,
    transactions: [makeTransaction()],
    meta: { openingBalance: 1000, closingBalance: 900, currency: 'INR' },
    ...overrides,
  };
}

function ccVerificationInputs(): CreditCardVerificationInputs {
  return {
    kind: 'credit_card',
    rawText: rawTextWithTxDetails,
    transactions: [makeTransaction({ sourceType: SourceType.CreditCard })],
    meta: {
      previousBalance: 1000,
      totalDue: 1100,
      currency: 'INR',
      purchasesAndCharges: 200,
      paymentsReceived: 100,
    },
  };
}

// ── Tests ──────────────────────────────────────────────────────────────────────

describe('attachVerificationToExtractionBundle', () => {

  it('returns bundle unchanged when verificationInputs is undefined', () => {
    const bundle = makeBundle({ verificationInputs: undefined });
    const result = attachVerificationToExtractionBundle(bundle);

    expect(result).toEqual(bundle);
    expect(result.verificationReport).toBeUndefined();
  });

  it('runs bank verification and adds report to bundle', () => {
    const bundle = makeBundle({
      verificationInputs: bankVerificationInputs(),
    });

    const result = attachVerificationToExtractionBundle(bundle);

    expect(result.verificationReport).toBeDefined();
    expect(result.warnings).toContain('existing warning');
  });

  it('adds warning when bank reconciliation fails', () => {
    const txn = makeTransaction();
    const bundle = makeBundle({
      verificationInputs: bankVerificationInputs({
        meta: { openingBalance: 1000, closingBalance: 500, currency: 'INR' },
        transactions: [txn],
      }),
    });

    const result = attachVerificationToExtractionBundle(bundle);

    expect(result.warnings.some((w) => w.includes('reconciliation difference'))).toBe(true);
  });

  it('does not add warning when bank reconciliation passes', () => {
    // openingBalance=1000, debit=100 → computed closing=900 → matches closingBalance=900
    const txn = makeTransaction();
    const bundle = makeBundle({
      verificationInputs: bankVerificationInputs({
        transactions: [txn],
      }),
    });

    const result = attachVerificationToExtractionBundle(bundle);

    expect(result.warnings).toHaveLength(1); // only the existing warning
  });

  it('runs both CC verifiers for credit card inputs', () => {
    const bundle = makeBundle({
      verificationInputs: ccVerificationInputs(),
    });

    const result = attachVerificationToExtractionBundle(bundle);

    expect(result.verificationReport?.ccAggregate).toMatchObject({
      statementTotals: { passed: true, computedTotalDue: 1100, statementTotalDue: 1100 },
      transactionSums: { passed: false, totalDebits: 100, totalCredits: 0, statementDebits: 200, statementPayments: 100 },
    });
    expect(result.warnings.join(' ')).toContain('transaction sums do not fully reconcile');
    expect(result.warnings.join(' ')).not.toContain('statement totals do not fully reconcile');
  });

  it('adds warning when CC verification fails', () => {
    const bundle = makeBundle({
      verificationInputs: {
        kind: 'credit_card',
        rawText: rawTextWithTxDetails,
        transactions: [makeTransaction({ sourceType: SourceType.CreditCard })],
        meta: {
          previousBalance: 5000,
          totalDue: 100,
          currency: 'INR',
          purchasesAndCharges: 200,
          paymentsReceived: 100,
        },
      },
    });

    const result = attachVerificationToExtractionBundle(bundle);

    expect(result.warnings.some((w) => w.includes('Credit card'))).toBe(true);
  });

  it('merges verification confidence into transactions', () => {
    const txn = makeTransaction();
    const bundle = makeBundle({
      transactions: [txn],
      verificationInputs: bankVerificationInputs({
        transactions: [txn],
      }),
    });

    const result = attachVerificationToExtractionBundle(bundle);

    expect(result.transactions).toHaveLength(1);
    const report = result.verificationReport!;
    const score = [...report.verified, ...report.rejected].find(row => row.id === txn.id)?.confidence;
    expect(score).toBeTypeOf('number');
    expect(result.transactions[0].verificationConfidence).toBe(score! / 100);
  });

  // ── Gap coverage ──────────────────────────────────────────────────────────────

  it('CC happy path — both statementTotals and transactionSums pass, no warning added', () => {
    const txn = makeTransaction({ type: 'debit', amount: 100, sourceType: SourceType.CreditCard });
    const bundle = makeBundle({
      verificationInputs: {
        kind: 'credit_card',
        rawText: '2024-01-15 Test Transaction 100 debit',
        transactions: [txn],
        meta: {
          previousBalance: 1000,
          totalDue: 1100,
          currency: 'INR',
          purchasesAndCharges: 100,
          paymentsReceived: 0,
        },
      },
    });

    const result = attachVerificationToExtractionBundle(bundle);

    // Only the pre-existing warning — no verification warning added
    expect(result.warnings).toEqual(['existing warning']);
    expect(result.verificationReport).toBeDefined();
    const report = result.verificationReport!;
    expect(report.ccAggregate!.statementTotals.passed).toBe(true);
    expect(report.ccAggregate!.transactionSums.passed).toBe(true);
  });

  it('CC individual sub-check — only statementTotals fails, warning still mentions it', () => {
    // previousBalance=1000, totalDue=5000 (way off), purchasesAndCharges=100, paymentsReceived=0
    // statementTotals: 1000 + 100 - 0 = 1100 ≠ 5000 → fails
    // transactionSums: totalDebits(100) ≈ purchasesAndCharges(100) ✓, totalCredits(0) ≈ paymentsReceived(0) ✓
    const txn = makeTransaction({ type: 'debit', amount: 100, sourceType: SourceType.CreditCard });
    const bundle = makeBundle({
      verificationInputs: {
        kind: 'credit_card',
        rawText: '2024-01-15 Test Transaction 100 debit',
        transactions: [txn],
        meta: {
          previousBalance: 1000,
          totalDue: 5000,
          currency: 'INR',
          purchasesAndCharges: 100,
          paymentsReceived: 0,
        },
      },
    });

    const result = attachVerificationToExtractionBundle(bundle);

    const ccWarning = result.warnings.find((w) => w.includes('Credit card'));
    expect(ccWarning).toBeDefined();
    const report = result.verificationReport!;
    expect(report.ccAggregate!.statementTotals.passed).toBe(false);
    expect(report.ccAggregate!.transactionSums.passed).toBe(true);
    expect(ccWarning).toContain('statement totals do not fully reconcile');
    expect(ccWarning).not.toContain('transaction sums');
  });

  it('bank reconciliation without sufficient evidence warns instead of inventing an unknown discrepancy', () => {
    // When openingBalance or closingBalance is undefined, reconcile() returns { passed: false }
    const txn = makeTransaction();
    const bundle = makeBundle({
      verificationInputs: bankVerificationInputs({
        meta: { openingBalance: undefined, closingBalance: undefined, currency: 'INR' },
        transactions: [txn],
      }),
    });

    const result = attachVerificationToExtractionBundle(bundle);

    const reconWarning = result.warnings.find((w) => w.includes('verification unavailable'));
    expect(reconWarning).toBeDefined();
    expect(result.warnings.some(warning => warning.includes('difference of unknown'))).toBe(false);
  });

  it('mergeVerificationConfidence with partially matching IDs — some verified, some not', () => {
    // Two transactions in bundle, but raw text only matches one of them.
    // The matched one gets verificationConfidence, the other receives a zero score.
    const matchedTxn = makeTransaction({ id: 'tx-matched', description: 'Test Transaction', amount: 100 });
    const unmatchedTxn = makeTransaction({ id: 'tx-unmatched', description: 'Completely Different Merchant XYZ999', amount: 99999 });
    const bundle = makeBundle({
      transactions: [matchedTxn, unmatchedTxn],
      verificationInputs: bankVerificationInputs({
        rawText: '2024-01-15 Test Transaction 100 debit',
        transactions: [matchedTxn, unmatchedTxn],
        meta: { openingBalance: 1000, closingBalance: 900, currency: 'INR' },
      }),
    });

    const result = attachVerificationToExtractionBundle(bundle);

    expect(result.transactions).toHaveLength(2);
    const matched = result.transactions.find((t) => t.id === 'tx-matched');
    const unmatched = result.transactions.find((t) => t.id === 'tx-unmatched');
    expect(matched).toBeDefined();
    expect(unmatched).toBeDefined();
    const report = result.verificationReport!;
    const scores = new Map([...report.verified, ...report.rejected].map(row => [row.id, row.confidence]));
    expect(scores.get('tx-matched')).not.toBe(scores.get('tx-unmatched'));
    expect(matched!.verificationConfidence).toBe(scores.get('tx-matched')! / 100);
    expect(unmatched!.verificationConfidence).toBe(scores.get('tx-unmatched')! / 100);
  });

  it('stamps verificationConfidence on the 0-1 scale, not the report 0-100 scale', () => {
    // The engine scores 0-100 (weighted sum up to 100); Transaction.verificationConfidence
    // is documented and consumed (ReviewTransactionRow) as 0-1. A matched transaction must
    // land in (0, 1] — never the raw 0-100 value, which would make every verified row trip
    // the row's diff check and skip its graduated bands.
    const matchedTxn = makeTransaction({ id: 'tx-matched', description: 'Test Transaction', amount: 100 });
    const bundle = makeBundle({
      transactions: [matchedTxn],
      verificationInputs: bankVerificationInputs({
        rawText: '2024-01-15 Test Transaction 100 debit',
        transactions: [matchedTxn],
        meta: { openingBalance: 1000, closingBalance: 900, currency: 'INR' },
      }),
    });

    const result = attachVerificationToExtractionBundle(bundle);
    const matched = result.transactions.find((t) => t.id === 'tx-matched');
    expect(matched?.verificationConfidence).toBeGreaterThan(0);
    expect(matched?.verificationConfidence).toBeLessThanOrEqual(1);
  });

  it('stamps verificationConfidence on rejected transactions (so the low score is displayable)', () => {
    // A row without matching source evidence is scored by the engine but the
    // score must reach the Transaction so the review tooltip can show the actual
    // verification confidence — otherwise a flagged row displays only its (high) category
    // confidence and hides the verification failure that flagged it.
    const rejectedTxn = makeTransaction({ id: 'tx-rejected', description: 'Phantom Not In Text', amount: 99999, type: 'debit' });
    const bundle = makeBundle({
      transactions: [rejectedTxn],
      verificationInputs: bankVerificationInputs({
        rawText: 'completely unrelated text with no amounts',
        transactions: [rejectedTxn],
        meta: { openingBalance: 1000, closingBalance: 1000, currency: 'INR' },
      }),
    });

    const result = attachVerificationToExtractionBundle(bundle);
    const stamped = result.transactions.find((t) => t.id === 'tx-rejected');
    expect(stamped?.verificationConfidence).toBeDefined();
    expect(stamped!.verificationConfidence).toBe(0);
  });

  // ── Nuanced warning tests ────────────────────────────────────────────────────

  it('bank: recon passes but unverified transactions → nuanced warning', () => {
    // opening=1000, credit=100, debit=0 → computed=1100, closing=1100 → recon passes
    // But rawText is generic — transaction won't verify against it
    const txn = makeTransaction({ amount: 100, type: 'credit', description: 'Something Not In Text' });
    const bundle = makeBundle({
      transactions: [txn],
      verificationInputs: bankVerificationInputs({
        rawText: 'unrelated text without transaction details',
        transactions: [txn],
        meta: { openingBalance: 1000, closingBalance: 1100, currency: 'INR' },
      }),
    });

    const result = attachVerificationToExtractionBundle(bundle);

    const warning = result.warnings.find((w) => w.includes('Reconciliation balanced'));
    expect(warning).toBeDefined();
    expect(warning).toContain('could not be fully checked against source text');
    expect(warning).not.toContain('overall confidence');
  });

  it('bank: recon fails → primary failure warning with difference', () => {
    const txn = makeTransaction();
    const bundle = makeBundle({
      verificationInputs: bankVerificationInputs({
        meta: { openingBalance: 1000, closingBalance: 500, currency: 'INR' },
        transactions: [txn],
      }),
    });

    const result = attachVerificationToExtractionBundle(bundle);

    const warning = result.warnings.find((w) => w.includes('Balance reconciliation difference'));
    expect(warning).toBeDefined();
    // Should NOT say "Reconciliation balanced"
    expect(warning).not.toContain('Reconciliation balanced');
  });

  it('CC: both fail → combined warning', () => {
    const txn = makeTransaction({ type: 'debit', amount: 100, sourceType: SourceType.CreditCard });
    const bundle = makeBundle({
      verificationInputs: {
        kind: 'credit_card',
        rawText: 'text',
        transactions: [txn],
        meta: {
          previousBalance: 5000,
          totalDue: 100,
          currency: 'INR',
          purchasesAndCharges: 9999,
          paymentsReceived: 0,
        },
      },
    });

    const result = attachVerificationToExtractionBundle(bundle);

    const warning = result.warnings.find((w) => w.includes('totals and transaction sums'));
    expect(warning).toBeDefined();
  });
  it('uses the classified row even when extraction still has the original subtype', () => {
    const original = makeTransaction({ id: 'fee', amount: 100, sourceType: SourceType.CreditCard });
    const classified = original.cloneWith({ transactionSubType: 'bank_charge' });
    const inputs = ccVerificationInputs();
    const result = attachVerificationToExtractionBundle(makeBundle({
      transactions: [classified], verificationInputs: { ...inputs, transactions: [original] },
    }));
    expect(result.verificationReport?.ccAggregate?.transactionSums.totalFees).toBe(100);
    expect(result.transactions[0]).toMatchObject({ id: 'fee', transactionSubType: 'bank_charge' });
    expect(result.transactions[0].verificationConfidence).toBeGreaterThan(0);
    expect(original.transactionSubType).not.toBe('bank_charge');
  });

  it.each([['USD', 'different billed currencies'], ['INR', 'too many decimal places']])(
    'explains invalid amounts for %s even when both balances exist', (localCurrency, reason) => {
      const rows = [makeTransaction({ amount: localCurrency === 'USD' ? 100 : 100.001, localCurrency })];
      const result = attachVerificationToExtractionBundle(makeBundle({
        transactions: rows, verificationInputs: bankVerificationInputs({ transactions: rows }),
      }));
      expect(result.warnings.join(' ')).toContain(reason);
      expect(result.warnings.join(' ')).not.toContain('balance is missing');
    });

  it('keeps the third decimal in a KWD discrepancy', () => {
    const rows = [makeTransaction({ amount: 100, localCurrency: 'KWD' })];
    const result = attachVerificationToExtractionBundle(makeBundle({
      currency: { code: 'KWD', symbol: 'KWD', name: 'Kuwaiti Dinar' },
      verificationInputs: bankVerificationInputs({ transactions: rows,
        meta: { openingBalance: 200, closingBalance: 101.001, currency: 'KWD' } }),
    }));
    expect(result.warnings.join(' ')).toContain('1.001 KWD');
  });
});
