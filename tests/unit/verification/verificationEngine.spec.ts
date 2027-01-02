import { identifyStatementDateOrder } from '@/lib/parsers/dateParser';
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { verifyStatement, dateMatchesInText, recheckStatementTotals } from '@/lib/verification/verificationEngine';
import { applyVerificationReviewReasons, refreshReviewDuplicateFlags } from '@/lib/review/reviewReasons';
import { validateCCCrossSection, validateBankCrossSection } from '@/lib/verification/mergeEngine';
import type { ExtractedTransaction } from '@/types/extractedTransaction';
import type { CCSummary, BankSummary } from '@/lib/parsers/extractSummary';
import { makeTransaction } from '@tests/unit/factories';
import { SourceType } from '@/models/SourceType';
import { TransactionType } from '@/models/TransactionType';

describe('source verification policy', () => {
  function compare(text: string, overrides: Parameters<typeof makeTransaction>[0] = {}) {
    const tx = makeTransaction({ date: '2025-07-15', description: 'Example merchant', amount: 1250,
      type: 'debit', sourceType: SourceType.CreditCard, ...overrides });
    const report = verifyStatement(text, [tx], { kind: 'credit_card' });
    const result = [...report.verified, ...report.rejected][0];
    return { result, flags: applyVerificationReviewReasons([tx], report)[0].reviewReasons };
  }

  it('keeps same-day purchases distinct when the second row lacks a trailing balance', () => {
    const text = 'Date||Description||Amount (INR)||Balance\n15/07/2025||River Cafe||100.00||500\n15/07/2025||River Cafe||250.00';
    const second = { sourceLine: 3, description: 'River Cafe' };
    const { result } = compare(text, { ...second, amount: 250 });
    expect(result.amount).toBe(250);
    expect(result.verification).toMatchObject({ lineMatched: true, amountMatched: true });
    // The first purchase cannot corroborate the same amount on line 3.
    const mistakenCopy = compare(text, { ...second, amount: 100 });
    expect(mistakenCopy.result.verification.amountMatched).toBe(false);
    expect(mistakenCopy.flags).toContain('amount_unconfirmed');
  });

  it.each([
    ['Original Amount||Points||Billed Amount', '40.72||115||3,504.27'],
    ['Billed Amount||Points||Original Amount', '3,504.27||115||40.72'],
  ])('checks the billed value independently of foreign money and rewards in %s', (header, cells) => {
    const text = `Date||Description||${header}\n15/07/2025||Example merchant||${cells}`;
    const billed = compare(text, { amount: 3504.27, sourceLine: 2 });
    expect(billed.result.verification.lineMatched).toBe(true);
    for (const amount of [40.72, 115]) {
      const { result, flags } = compare(text, { amount, sourceLine: 2 });
      expect(result.amount).toBe(amount);
      expect(result.verification.amountMatched).toBe(false);
      expect(flags).toContain('amount_unconfirmed');
    }
  });

  it('does not accept points or the original charge when both currency codes appear in the headings', () => {
    const text = 'Date||Description||Original amount (USD)||Points||Billed amount (INR)\n15/07/2025||Example merchant||40.72||115||3,504.27';
    for (const amount of [40.72, 115]) {
      expect(compare(text, { amount, sourceLine: 2 }).flags).toContain('amount_unconfirmed');
    }
  });

  it('distinguishes four fils even when the difference is below half a cent', () => {
    const text = 'Date||Description||Amount (KWD)\n15/07/2025||Example merchant||1.234';
    const row = { localCurrency: 'KWD', sourceLine: 2 };
    expect(compare(text, { ...row, amount: 1.234 }).result.verification.lineMatched).toBe(true);
    expect(compare(text, { ...row, amount: 1.230 }).flags).toContain('amount_unconfirmed');
  });

  it.each([0.9, 90, 117.30, 11730])('requires the printed credit amount %s without rescaling it', amount => {
    const text = `Date||Description||Amount\n15/07/2025||Example merchant||${amount.toFixed(2)} Cr`;
    const row = { sourceLine: 2, type: 'credit' as const };
    expect(compare(text, { ...row, amount }).result.verification.lineMatched).toBe(true);
    expect(compare(text, { ...row, amount: amount * 100 }).result.verification.amountMatched).toBe(false);
  });

  it('does not flag a correct purchase merely because direction evidence is absent', () => {
    const { result, flags } = compare('15/07/2025 Example merchant 1,250.00');
    expect(result.verification).toMatchObject({ dateMatched: true, typeMatched: false });
    expect(flags).not.toContain('low_confidence');
    expect(flags).not.toContain('possible_direction_mismatch');
  });

  it('flags an invented date even when description, amount and source reference match', () => {
    const { result, flags } = compare('1 Example merchant 1,250.00', { sourceLine: 1 });
    expect(result.verification.dateMatched).toBe(false);
    expect(flags).toContain('date_unchecked');
  });

  it('detects an explicit credit contradiction after a formatted decimal', () => {
    const { result, flags } = compare('15/07/2025 Example merchant 1,250.00 Cr');
    expect(flags).toContain('possible_direction_mismatch');
    expect(result.verification.typeContradicted).toBe(true);
  });

  it('preserves the credit contradiction when the structured matcher supplies it', () => {
    const { flags } = compare('Date||Description||Amount\n15/07/2025||Example merchant||1250.00 Cr');
    expect(flags).toContain('possible_direction_mismatch');
  });

  it('keeps the date unconfirmed when only the date is on the cited line', () => {
    const { result, flags } = compare('15/07/2025\nExample merchant\n1250.00', { sourceLine: 1 });
    expect(result.verification.dateCheck).toBe('unconfirmed');
    expect(flags).toContain('date_unchecked');
  });

  it('flags a wrong date despite an otherwise matching source row', () => {
    expect(compare('16/07/2025 Example merchant 1250.00').flags).toContain('date_unchecked');
  });

  it.each(['ccStatement', 'bankStatement'])('compares correct transactions in %s with and without references', fixture => {
    const text = readFileSync(`tests/fixtures/golden/${fixture}.txt`, 'utf8');
    const rows = text.split(/\r?\n/).flatMap((line, index) => {
      const match = line.match(/^(\d{2})\/(\d{2})\/(\d{4})\s+(.+)$/);
      if (!match) return [];
      const [description, amount] = match[4].split(/\s{2,}/);
      // These are the known credit entries in the bank fixture, not a production classifier.
      const credit = fixture === 'bankStatement' && /SALARY|FREELANCE|DEPOSIT|INTEREST CREDIT/.test(description);
      return [makeTransaction({ description, amount: Number(amount.replace(/,/g, '')),
        date: `${match[3]}-${match[2]}-${match[1]}`, type: credit ? 'credit' : 'debit',
        sourceLine: index + 1, sourceType: fixture === 'bankStatement' ? SourceType.Bank : SourceType.CreditCard })];
    });
    expect(rows).toHaveLength(fixture === 'bankStatement' ? 17 : 16);
    for (const references of [false, true]) {
      const input = references ? rows : rows.map(row => row.cloneWith({ sourceLine: undefined }));
      const report = verifyStatement(text, input, { kind: fixture === 'bankStatement' ? 'bank' : 'credit_card' });
      const results = [...report.verified, ...report.rejected];
      expect(results).toHaveLength(rows.length);
      expect(report.verified).toHaveLength(rows.length);
    }
  });

  it('does not mistake a description contradiction for a direction contradiction', () => {
    const { result, flags } = compare('Date||Description||Amount\n15/07/2025||Another business||1250.00 Cr', { type: 'credit' });
    expect(result.verification.descriptionMatched).toBe(false);
    expect(flags).not.toContain('possible_direction_mismatch');
  });

  it('reports both missing amount and description evidence', () => {
    const { result, flags } = compare('15/07/2025 Another business 50.00');
    expect(result.verification).toMatchObject({ amountMatched: false, descriptionMatched: false });
    expect(flags).toContain('low_confidence');
  });

  it('keeps an ambiguous date unresolved after its advisory is dismissed', () => {
    const tx = makeTransaction({ date: '2025-07-04', description: 'Example merchant', amount: 1250 })
      .cloneWith({ reviewReasons: [], dismissedReviewReasons: ['date_interpretation_uncertain'] });
    const report = verifyStatement('04/07/2025 Example merchant 1250.00', [tx], { kind: 'bank' });
    expect(report.rejected[0].verification.dateCheck).toBe('inconclusive');
    expect(applyVerificationReviewReasons([tx], report)[0].reviewReasons)
      .not.toContain('date_interpretation_uncertain');
  });
});

describe('duplicate flags after Review edits', () => {
  const debit = makeTransaction({ id: 'debit', date: '2025-11-03', amount: 500, description: 'Shop refund', type: 'debit' });
  const flagged = debit.cloneWith({ id: 'flagged', reviewReasons: ['fingerprint_collision', 'source_line_missing'] });
  const refund = flagged.cloneWith({ type: TransactionType.Credit, transactionSubType: 'refund' });

  it('clears the stale flag after a direction correction and preserves other review reasons', () => {
    const updated = refreshReviewDuplicateFlags([debit, refund], flagged, refund);
    expect(updated[1].reviewReasons).toEqual(['source_line_missing']);
    expect(updated[1].dismissedReviewReasons).toEqual([]);
    expect(flagged.reviewReasons).toContain('fingerprint_collision');
  });

  it('retains the flag when a credit peer still exists or only classification changes', () => {
    const creditPeer = refund.cloneWith({ id: 'credit-peer', reviewReasons: [] });
    const stillPossible = [debit, refund, creditPeer];
    expect(refreshReviewDuplicateFlags(stillPossible, flagged, refund)).toBe(stillPossible);
    const recategorized = flagged.cloneWith({ category: 'groceries' });
    const classificationOnly = [debit, recategorized];
    expect(refreshReviewDuplicateFlags(classificationOnly, flagged, recategorized)).toBe(classificationOnly);
  });

  it('clears the flag on the other row when its matching debit is corrected', () => {
    const correctedPeer = debit.cloneWith({ type: TransactionType.Credit, transactionSubType: 'refund' });
    expect(refreshReviewDuplicateFlags([correctedPeer, flagged], debit, correctedPeer)[1].reviewReasons)
      .toEqual(['source_line_missing']);
  });
});

describe('complete source-date evidence', () => {
  it.each([false, true])('does not claim a date match when its uncertainty flag is dismissed=%s', dismissed => {
    const row = makeTransaction({ date: '2025-07-04', amount: 100, description: 'Example merchant', sourceLine: 2 })
      .cloneWith({ reviewReasons: dismissed ? [] : ['date_interpretation_uncertain'],
        dismissedReviewReasons: dismissed ? ['date_interpretation_uncertain'] : [] });
    const report = verifyStatement('Date||Description||Amount\n04/07/2025||Example merchant||100.00', [row], { kind: 'bank' });
    const result = [...report.verified, ...report.rejected][0];
    expect(result.verification.dateMatched).toBe(false);
    expect(result.verification.dateCheck).toBe('inconclusive');
    expect(result.confidence).toBeLessThan(100);
    const edited = row.cloneWith({ date: '2025-07-05', reviewReasons: [], dismissedReviewReasons: [] });
    const refreshed = recheckStatementTotals([edited], { kind: 'bank' }, report);
    expect([...refreshed.verified, ...refreshed.rejected][0].verification.dateCheck).toBe('not_rechecked');
    expect(row.date.getDate()).toBe(4);
  });
  it('does not manufacture a second date from a year-first named-month token', () => {
    const wrong = makeTransaction({ date: '2015-01-23' });
    const actual = makeTransaction({ date: '2024-01-15' });
    expect(dateMatchesInText('2024-Jan-15', wrong)).toBe(false);
    expect(dateMatchesInText('2024-Jan-15', actual)).toBe(true);
  });
  it('does not prove a transaction date with a numeric summary item', () => {
    expect(dateMatchesInText('33', makeTransaction({ date: '2033-01-01' }))).toBe(false);
    expect(dateMatchesInText('0', makeTransaction({ date: '2000-01-01' }))).toBe(false);
  });
  it('still recognizes both spaced posting and value dates in the supplied order', () => {
    const source = 'posted 05 06 2024; value 06 06 2024';
    expect(dateMatchesInText(source, makeTransaction({ date: '2024-05-06' }), 'MDY')).toBe(true);
    expect(dateMatchesInText(source, makeTransaction({ date: '2024-06-06' }), 'MDY')).toBe(true);
  });
});

describe('verification of an annotation beside a merchant cell', () => {
  const lines = Array<string>(69).fill('');
  lines[45] = 'DATE & TIME||TRANSACTION DESCRIPTION||REWARDS||||||AMOUNT||PI';
  lines[46] = '03/09/2025 00:00||Earlier merchant||||C||||8.53||l';
  lines[60] = 'DATE & TIME||||TRANSACTION DESCRIPTION||REWARDS||||||||AMOUNT||PI';
  lines[68] = '12/09/2025 21:04||EMI||SwiggyBengaluru||||C||||||14,897.00||l';
  const text = lines.join('\n');

  it('rejects EMI from the unnamed cell even when date, amount and source line match', () => {
    const tx = makeTransaction({ description: 'EMI', date: '2025-09-12', amount: 14897,
      type: 'debit', sourceLine: 69, sourceType: SourceType.CreditCard });
    const result = verifyStatement(text, [tx], { kind: 'credit_card' });
    expect(result.verified).toHaveLength(0);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].confidence).toBeLessThan(75);
    expect(result.rejected[0].verification).toMatchObject({ amountMatched: true,
      dateMatched: true, descriptionUnconfirmed: true, descriptionMatched: false, sourceFieldsContradicted: true });
    expect(result.rejected[0].description).toBe('EMI'); // Flag, never silently replace.
  });

  it('verifies Swiggy from the current header rather than the earlier layout', () => {
    const tx = makeTransaction({ description: 'SwiggyBengaluru', date: '2025-09-12', amount: 14897,
      type: 'debit', sourceLine: 69, sourceType: SourceType.CreditCard });
    const result = verifyStatement(text, [tx], { kind: 'credit_card' });
    expect(result.rejected).toHaveLength(0);
    expect(result.verified).toHaveLength(1);
    expect(result.verified[0].verification.descriptionMatched).toBe(true);
  });

  it('does not prohibit EMI when it is actually in the description cell', () => {
    const raw = 'Date||Description||Amount\n12/09/2025||EMI||14897.00';
    const tx = makeTransaction({ description: 'EMI', date: '2025-09-12', amount: 14897, type: 'debit' });
    expect(verifyStatement(raw, [tx], { kind: 'credit_card' }).verified).toHaveLength(1);
  });
});

describe('verifyStatement — bank verification', () => {
  const rawText = `
    Date        Description                Debit       Credit      Balance
    01/01/2024  AMAZON INDIA PURCHASE     1,299.00                 48,701.00
    15/01/2024  SALARY CREDIT                          50,000.00   98,701.00
    20/01/2024  SWIGGY FOOD ORDER           350.00                  98,351.00
  `;

  it('verifies transactions that appear in raw text (context matching)', () => {
    // Use simple raw text without commas to avoid normalization stripping them
    const simpleRawText = `2024-01-15 AMAZON PURCHASE 1299 debit balance 48701`;
    const txns = [
      makeTransaction({ description: 'AMAZON PURCHASE', amount: 1299, type: 'debit', date: '2024-01-15', balance: 48701 }),
    ];
    const result = verifyStatement(simpleRawText, txns, { kind: 'bank', openingBalance: 50000, closingBalance: 50000 });
    expect(result.verified.length).toBeGreaterThan(0);
    expect(result.verified[0].confidence).toBeGreaterThanOrEqual(75);
  });

  it('rejects transactions not found in text', () => {
    const txns = [
      makeTransaction({ description: 'TOTALLY FAKE MERCHANT', amount: 999999, type: 'debit' }),
    ];
    const result = verifyStatement(rawText, txns, { kind: 'bank' });
    expect(result.rejected.length).toBeGreaterThan(0);
    expect(result.verified.length).toBe(0);
  });

  it('rejects hallucinated duplicate (one occurrence in text, two extraction objects)', () => {
    const simpleRawText = `2024-01-15 AMAZON PURCHASE 1299 debit`;
    const txn1 = makeTransaction({ description: 'AMAZON PURCHASE', amount: 1299, type: 'debit', date: '2024-01-15' });
    const txn2 = makeTransaction({ description: 'AMAZON PURCHASE', amount: 1299, type: 'debit', date: '2024-01-15' });
    const result = verifyStatement(simpleRawText, [txn1, txn2], { kind: 'bank' });
    // Only one occurrence of 1299 in text — second extraction has no evidence, so rejected
    expect(result.verified.length).toBe(1);
    expect(result.rejected.length).toBe(1);
  });

  it('computes overall confidence', () => {
    const txns = [
      makeTransaction({ description: 'AMAZON INDIA PURCHASE', amount: 1299, type: 'debit', date: '2024-01-01' }),
    ];
    const result = verifyStatement(rawText, txns, { kind: 'bank', openingBalance: 50000, closingBalance: 98351 });
    expect(result.overallConfidence).toBeGreaterThanOrEqual(0);
    expect(result.overallConfidence).toBeLessThanOrEqual(100);
  });
});

describe('verifyStatement — reconciliation', () => {
  it('passes reconciliation when math holds even with zero transactions verified', () => {
    const txns = [
      makeTransaction({ amount: 1000, type: 'credit' }),
      makeTransaction({ amount: 300, type: 'debit' }),
    ];
    // Balance equation holds (50000 + 1000 - 300 = 50700) — reconciliation passes on its own merit.
    const result = verifyStatement('text', txns, { kind: 'bank', openingBalance: 50000, closingBalance: 50700 });
    expect(result.verified.length).toBe(0);
    expect(result.reconciliation.passed).toBe(true);
  });

  it('fails when balance equation does not hold', () => {
    const txns = [
      makeTransaction({ amount: 1000, type: 'credit' }),
    ];
    const result = verifyStatement('text', txns, { kind: 'bank', openingBalance: 50000, closingBalance: 100000 });
    expect(result.reconciliation.passed).toBe(false);
    expect(result.reconciliation.difference).toBe(49000);
  });

  it('returns not passed when balances are missing', () => {
    const result = verifyStatement('text', [], { kind: 'bank' });
    expect(result.reconciliation.passed).toBe(false);
  });
});

describe('CC aggregate checks via verifyStatement', () => {
  it('passes when statement totals formula holds', () => {
    const txns = [
      makeTransaction({ amount: 10000, type: 'debit', description: 'AMAZON' }),
      makeTransaction({ amount: 5000, type: 'credit', description: 'PAYMENT' }),
    ];
    // The fixture supplies no usable dates. Reconciliation still uses both rows.
    const rawText = 'AMAZON 10000 dr\nPAYMENT 5000 cr';
    // PreviousBalance(30000) + Debits(10000) - Credits(5000) = 35000
    const result = verifyStatement(rawText, txns, {
      kind: 'credit_card',
      previousBalance: 30000,
      totalDue: 35000,
      purchasesAndCharges: 10000,
      paymentsReceived: 5000,
    });
    expect(result.rejected).toHaveLength(2);
    expect(result.ccAggregate!.statementTotals.passed).toBe(true);
    expect(result.reconciliation.difference).toBe(0);
    expect(result.ccAggregate!.statementTotals.passed && result.ccAggregate!.transactionSums.passed).toBe(true);
  });

  it('fails when statement totals do not match', () => {
    const txns = [
      makeTransaction({ amount: 1000, type: 'debit' }),
    ];
    // Previous(30000) + Debits(1000) - Credits(0) = 31000, but expected 50000
    const result = verifyStatement('text', txns, {
      kind: 'credit_card',
      previousBalance: 30000,
      totalDue: 50000,
    });
    expect(result.ccAggregate!.statementTotals.passed).toBe(false);
  });

  it('verifies transaction sums by type', () => {
    const txns = [
      makeTransaction({ amount: 5000, type: 'debit', transactionSubType: 'purchase' }),
      makeTransaction({ amount: 3000, type: 'credit', transactionSubType: 'debt' }),
    ];
    const result = verifyStatement('text', txns, {
      kind: 'credit_card',
      purchasesAndCharges: 5000,
      paymentsReceived: 3000,
    });
    expect(result.ccAggregate!.transactionSums.passed).toBe(true);
  });

  it('does not claim a match when statement meta fields are undefined', () => {
    const txns = [
      makeTransaction({ amount: 1000, type: 'debit' }),
    ];
    const result = verifyStatement('text', txns, { kind: 'credit_card' });
    expect(result.ccAggregate!.transactionSums.passed).toBe(false);
    expect(result.ccAggregate!.transactionSums.comparisonIssue).toBeTruthy();
  });

  it('calculates correct subtype breakdown', () => {
    const txns = [
      makeTransaction({ amount: 1000, type: 'debit', transactionSubType: 'purchase' }),
      makeTransaction({ amount: 500, type: 'debit', transactionSubType: 'bank_charge' }),
      makeTransaction({ amount: 200, type: 'credit', transactionSubType: 'rewards' }),
    ];
    const result = verifyStatement('text', txns, { kind: 'credit_card' });
    expect(result.ccAggregate!.transactionSums.totalDebits).toBe(1500);
    expect(result.ccAggregate!.transactionSums.totalCredits).toBe(200);
    expect(result.ccAggregate!.transactionSums.totalFees).toBe(500);
  });
});

describe('validateCCCrossSection', () => {
  it('returns empty when debit total matches purchasesAndCharges AND credits match paymentsReceived', () => {
    const warnings = validateCCCrossSection(
      { purchasesAndCharges: 10000, paymentsReceived: 5000 } as CCSummary,
      [
        { amount: 5000, type: 'debit' } as ExtractedTransaction,
        { amount: 5000, type: 'debit' } as ExtractedTransaction,
        { amount: 5000, type: 'credit' } as ExtractedTransaction,
      ],
    );
    expect(warnings).toEqual([]);
  });

  it('returns empty when both fields are null', () => {
    const warnings = validateCCCrossSection(
      { purchasesAndCharges: null, paymentsReceived: null } as CCSummary,
      [{ amount: 1000, type: 'debit' }] as ExtractedTransaction[],
    );
    expect(warnings).toEqual([]);
  });

  it('returns empty for empty transactions', () => {
    const warnings = validateCCCrossSection(
      { purchasesAndCharges: 10000, paymentsReceived: 0 } as CCSummary,
      [],
    );
    expect(warnings).toEqual([]);
  });

  it('warns when debit total differs by > 15%', () => {
    const warnings = validateCCCrossSection(
      { purchasesAndCharges: 10000, paymentsReceived: 0 } as CCSummary,
      [{ amount: 1000, type: 'debit' }] as ExtractedTransaction[],
    );
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain('cross-section');
    expect(warnings[0]).toContain('90.0%');
  });

  it('warns when credit total differs by > 15%', () => {
    const warnings = validateCCCrossSection(
      { purchasesAndCharges: 0, paymentsReceived: 10000 } as CCSummary,
      [{ amount: 1000, type: 'credit' }] as ExtractedTransaction[],
    );
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain('paymentsReceived');
  });

  it('passes within 15% tolerance', () => {
    // purchasesAndCharges=1000, txn debit=1100 → 10% diff
    const warnings = validateCCCrossSection(
      { purchasesAndCharges: 1000, paymentsReceived: 0 } as CCSummary,
      [{ amount: 1100, type: 'debit' }] as ExtractedTransaction[],
    );
    expect(warnings).toEqual([]);
  });
});

describe('validateBankCrossSection', () => {
  it('returns empty when balance equation holds', () => {
    const warnings = validateBankCrossSection(
      { openingBalance: 50000, closingBalance: 50700, statementDate: '2024-01-31', statementPeriodStart: null, statementPeriodEnd: null } as BankSummary,
      [
        { amount: 1000, type: 'credit' } as ExtractedTransaction,
        { amount: 300, type: 'debit' } as ExtractedTransaction,
      ],
    );
    expect(warnings).toEqual([]);
  });

  it('warns when balance equation fails', () => {
    const warnings = validateBankCrossSection(
      { openingBalance: 50000, closingBalance: 100000, statementDate: '2024-01-31', statementPeriodStart: null, statementPeriodEnd: null } as BankSummary,
      [{ amount: 1000, type: 'credit' } as ExtractedTransaction],
    );
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain('cross-section');
    expect(warnings[0]).toContain('openingBalance');
  });

  it('returns empty when summary has null balances', () => {
    const warnings = validateBankCrossSection(
      { openingBalance: null, closingBalance: null, statementDate: '2024-01-31', statementPeriodStart: null, statementPeriodEnd: null } as BankSummary,
      [{ amount: 1000, type: 'credit' } as ExtractedTransaction],
    );
    expect(warnings).toEqual([]);
  });

  it('returns empty for empty transactions', () => {
    const warnings = validateBankCrossSection(
      { openingBalance: 50000, closingBalance: 50000, statementDate: '2024-01-31', statementPeriodStart: null, statementPeriodEnd: null } as BankSummary,
      [],
    );
    expect(warnings).toEqual([]);
  });

  it('warns even for half a currency unit', () => {
    // opening(50000) + credit(1000) = 51000, closing=50999.50 → diff=0.50
    const warnings = validateBankCrossSection(
      { openingBalance: 50000, closingBalance: 50999.50, statementDate: '2024-01-31', statementPeriodStart: null, statementPeriodEnd: null } as BankSummary,
      [{ amount: 1000, type: 'credit' }] as ExtractedTransaction[],
    );
    expect(warnings).toHaveLength(1);
  });
});

describe('CC aggregate — partial transaction sums', () => {
  it('does not invent a combined debit total from an isolated interest figure', () => {
    const txns = [
      makeTransaction({ amount: 1000, type: 'debit', transactionSubType: 'bank_charge' }),
    ];
    const result = verifyStatement('text', txns, {
      kind: 'credit_card',
      interestCharged: 9999, // Very different from actual fees (1000)
    });
    expect(result.ccAggregate!.transactionSums.statementDebits).toBeUndefined();
    expect(result.ccAggregate!.transactionSums.statementFees).toBeUndefined();
  });

  it('marks transaction sums as failed when purchases and payments mismatch but fees match', () => {
    const txns = [
      makeTransaction({ amount: 500, type: 'debit', transactionSubType: 'purchase' }),
      makeTransaction({ amount: 200, type: 'credit', transactionSubType: 'debt' }),
      makeTransaction({ amount: 100, type: 'debit', transactionSubType: 'bank_charge' }),
    ];
    const result = verifyStatement('text', txns, {
      kind: 'credit_card',
      purchasesAndCharges: 9999,
      paymentsReceived: 9999,
      interestCharged: 100,
    });
    expect(result.ccAggregate!.transactionSums.passed).toBe(false);
    // The summary does not establish an independent fee comparison.
    expect(result.ccAggregate!.transactionSums.statementFees).toBeUndefined();
    expect(result.ccAggregate!.transactionSums.totalFees).toBe(100);
  });
});

describe('CC aggregate — subtype decomposition', () => {
  it('detects debit amounts exceeding the combined purchases/charges summary', () => {
    const txns = [
      makeTransaction({ amount: 1000, type: 'debit', transactionSubType: 'purchase' }),
      makeTransaction({ amount: 500, type: 'debit', transactionSubType: 'bank_charge' }),
      makeTransaction({ amount: 300, type: 'credit', transactionSubType: 'debt' }),
    ];
    const result = verifyStatement('text', txns, {
      kind: 'credit_card',
      purchasesAndCharges: 1000,
      paymentsReceived: 300,
    });
    expect(result.ccAggregate!.transactionSums.passed).toBe(false);
    expect(result.ccAggregate!.transactionSums.totalFees).toBe(500);
  });

  it('passes when debits match full statement stack including fees', () => {
    const txns = [
      makeTransaction({ amount: 1000, type: 'debit', transactionSubType: 'purchase' }),
      makeTransaction({ amount: 500, type: 'debit', transactionSubType: 'bank_charge' }),
      makeTransaction({ amount: 300, type: 'credit', transactionSubType: 'debt' }),
    ];
    const result = verifyStatement('text', txns, {
      kind: 'credit_card',
      purchasesAndCharges: 1000,
      interestCharged: 500,
      paymentsReceived: 300,
      previousBalance: 0,
      totalDue: 1200, // Summary equation establishes the 500 is additional.
    });
    expect(result.ccAggregate!.transactionSums.statementDebits).toBe(1500);
    expect(result.ccAggregate!.transactionSums.passed).toBe(true);
  });

  it('fails when the combined credit summary omits a recorded cashback credit', () => {
    const txns = [
      makeTransaction({ amount: 1000, type: 'debit', transactionSubType: 'purchase' }),
      makeTransaction({ amount: 300, type: 'credit', transactionSubType: 'debt' }),
      makeTransaction({ amount: 200, type: 'credit', transactionSubType: 'rewards' }),
    ];
    const result = verifyStatement('text', txns, {
      kind: 'credit_card',
      purchasesAndCharges: 1000,
      paymentsReceived: 300,
      cashbackEarned: 200,
    });
    expect(result.ccAggregate!.transactionSums.passed).toBe(false);
  });

  it('passes when combined payments/credits includes cashback once', () => {
    const txns = [
      makeTransaction({ amount: 1000, type: 'debit', transactionSubType: 'purchase' }),
      makeTransaction({ amount: 300, type: 'credit', transactionSubType: 'debt' }),
      makeTransaction({ amount: 200, type: 'credit', transactionSubType: 'rewards' }),
    ];
    const result = verifyStatement('text', txns, {
      kind: 'credit_card',
      purchasesAndCharges: 1000,
      paymentsReceived: 500,
      cashbackEarned: 200,
    });
    expect(result.ccAggregate!.transactionSums.passed).toBe(true);
  });

  it('uses the credited cashback, not the earned figure, when they differ', () => {
    // Earned cashback is not a credit-total operand.
    const txns = [
      makeTransaction({ amount: 1000, type: 'debit', transactionSubType: 'purchase' }),
      makeTransaction({ amount: 300, type: 'credit', transactionSubType: 'debt' }),
      makeTransaction({ amount: 513, type: 'credit', transactionSubType: 'rewards' }),
    ];
    const result = verifyStatement('text', txns, {
      kind: 'credit_card',
      purchasesAndCharges: 1000,
      paymentsReceived: 813,
      cashbackEarned: 657, // differs from the credited rewards transaction (513)
    });
    // The independently extracted combined credit total is 813, not 813 + 513 or + 657.
    expect(result.ccAggregate!.transactionSums.passed).toBe(true);
  });
});

describe('verifyStatement — type matching with contradictory evidence', () => {
  it('does NOT let ambient credit keywords contradict a debit (credit-card statements)', () => {
    // Credit-card statements contain "credit" everywhere (credit card, credit limit).
    // A correctly extracted debit whose amount merely sits NEAR such ambient text — not
    // adjacent to the amount — must not be branded a type contradiction. Only a hard
    // marker (Cr/Dr suffix, +/- sign) may contradict; keyword-only opposition resolves
    // to 'none'. A missing indicator alone does not contradict the row.
    const rawText = 'credit card statement 2024-01-15 AVENUE E COMMERCE 130.00 balance 5000';
    const txn = makeTransaction({ description: 'AVENUE E COMMERCE', amount: 130, type: 'debit', date: '2024-01-15' });
    const result = verifyStatement(rawText, [txn], { kind: 'bank' });
    expect(result.verified.length).toBe(1);
  });

  it('rejects credit transaction with contradictory debit evidence', () => {
    // A credit transaction found in raw text with "debit" keyword but no "credit" keyword.
    const rawText = '2024-01-15 refund -1500 debit inr';
    const txn = makeTransaction({ description: 'refund', amount: 1500, type: 'credit', date: '2024-01-15' });
    const result = verifyStatement(rawText, [txn], { kind: 'bank' });
    expect(result.verified.length).toBe(0);
    expect(result.rejected.length).toBe(1);
  });

  it('rejects credit transaction with DR suffix after amount', () => {
    // A credit transaction where raw text has "1500dr" suffix (DR after amount)
    const rawText = '2024-01-15 transfer -1500dr inr';
    const txn = makeTransaction({ description: 'transfer', amount: 1500, type: 'credit', date: '2024-01-15' });
    const result = verifyStatement(rawText, [txn], { kind: 'bank' });
    expect(result.verified.length).toBe(0);
    expect(result.rejected.length).toBe(1);
  });
});

describe('verifyStatement — reconciliation with verified transactions', () => {
  it('runs reconciliation with both credit and debit verified transactions', () => {
    // Provide raw text where both credit and debit transactions verify
    // and pass openingBalance/closingBalance so reconciliation runs fully
    const rawText = '2024-01-15 amazon 1500 debit inr balance 48500\n2024-01-16 salary 5000 credit inr balance 53500';
    const txns = [
      makeTransaction({ description: 'amazon', amount: 1500, type: 'debit', date: '2024-01-15' }),
      makeTransaction({ description: 'salary', amount: 5000, type: 'credit', date: '2024-01-16' }),
    ];
    const result = verifyStatement(rawText, txns, { kind: 'bank', openingBalance: 50000, closingBalance: 53500 });
    // Both should verify (amount + type + date + description = 100)
    expect(result.verified.length).toBe(2);
    // Reconciliation should run: 50000 + 5000 - 1500 = 53500 = closingBalance
    expect(result.reconciliation.passed).toBe(true);
  });

  it('falls back to amount-context matching when no date anchor is near the amount', () => {
    const rawText = 'some text without dates and amount 1500 inr debit more padding text here';
    const txn = makeTransaction({ description: 'text', amount: 1500, type: 'debit', date: new Date('2020-01-01') });
    const result = verifyStatement(rawText, [txn], { kind: 'bank' });
    expect(result.verified).toHaveLength(0);
    expect(result.rejected[0].verification).toMatchObject({
      amountMatched: true, descriptionMatched: true, dateCheck: 'unconfirmed',
    });
    expect(applyVerificationReviewReasons([txn], result)[0].reviewReasons).toContain('date_unchecked');
  });
});

describe('verifyStatement — debit type matching branches', () => {
  it('rejects debit transaction with contradictory credit evidence', () => {
    // A debit transaction found in raw text with "credit" keyword but no "debit" keyword.
    const rawText = '2024-01-15 refund +1500 credit inr';
    const txn = makeTransaction({ description: 'refund', amount: 1500, type: 'debit', date: '2024-01-15' });
    const result = verifyStatement(rawText, [txn], { kind: 'bank' });
    expect(result.verified.length).toBe(0);
    expect(result.rejected.length).toBe(1);
  });

  it('rejects debit transaction with CR suffix after amount', () => {
    // A debit transaction where raw text has "1500cr" suffix (CR after amount)
    const rawText = '2024-01-15 transfer +1500cr inr';
    const txn = makeTransaction({ description: 'transfer', amount: 1500, type: 'debit', date: '2024-01-15' });
    const result = verifyStatement(rawText, [txn], { kind: 'bank' });
    expect(result.verified.length).toBe(0);
    expect(result.rejected.length).toBe(1);
  });
});

describe('verifyStatement — structured row matching', () => {
  const columnarRawText = [
    'Date||Description||Debit||Credit||Balance',
    '01/01/2024||AMAZON INDIA PURCHASE||1299.00||||48701.00',
    '15/01/2024||SALARY CREDIT||||50000.00||98701.00',
    '20/01/2024||SWIGGY FOOD ORDER||350.00||||98351.00',
  ].join('\n');

  it('verifies transactions using structured column matching', () => {
    const txns = [
      makeTransaction({ description: 'AMAZON INDIA PURCHASE', amount: 1299, type: 'debit', date: '2024-01-01' }),
    ];
    const result = verifyStatement(columnarRawText, txns, { kind: 'bank', openingBalance: 50000, closingBalance: 98351 });
    expect(result.verified.length).toBe(1);
    expect(result.verified[0].verification.amountMatched).toBe(true);
    expect(result.verified[0].verification.typeMatched).toBe(true);
  });

  it('determines type from debit/credit column position', () => {
    const txns = [
      makeTransaction({ description: 'SALARY CREDIT', amount: 50000, type: 'credit', date: '2024-01-15' }),
    ];
    const result = verifyStatement(columnarRawText, txns, { kind: 'bank' });
    expect(result.verified.length).toBe(1);
    expect(result.verified[0].verification.typeMatched).toBe(true);
  });

  it('handles duplicate amounts via row consumption', () => {
    const rawText = [
      'Date||Description||Debit||Credit||Balance',
      '01/01/2024||ATM WITHDRAWAL||500.00||||49500.00',
      '05/01/2024||ATM WITHDRAWAL||500.00||||49000.00',
    ].join('\n');
    const txns = [
      makeTransaction({ description: 'ATM WITHDRAWAL', amount: 500, type: 'debit', date: '2024-01-01' }),
      makeTransaction({ description: 'ATM WITHDRAWAL', amount: 500, type: 'debit', date: '2024-01-05' }),
    ];
    const result = verifyStatement(rawText, txns, { kind: 'bank' });
    expect(result.verified.length).toBe(2);
  });

  it('falls back to progressive matching for transactions not in structured rows', () => {
    const txns = [
      makeTransaction({ description: 'AMAZON INDIA PURCHASE', amount: 1299, type: 'debit', date: '2024-01-01' }),
      makeTransaction({ description: 'PHANTOM TRANSACTION', amount: 99999, type: 'debit', date: '2024-01-30' }),
    ];
    const result = verifyStatement(columnarRawText, txns, { kind: 'bank' });
    expect(result.verified.length).toBe(1);
    expect(result.rejected.length).toBe(1);
  });

  it('reconciliation works with structured matching results', () => {
    const txns = [
      makeTransaction({ description: 'AMAZON INDIA PURCHASE', amount: 1299, type: 'debit', date: '2024-01-01' }),
      makeTransaction({ description: 'SALARY CREDIT', amount: 50000, type: 'credit', date: '2024-01-15' }),
      makeTransaction({ description: 'SWIGGY FOOD ORDER', amount: 350, type: 'debit', date: '2024-01-20' }),
    ];
    const result = verifyStatement(columnarRawText, txns, { kind: 'bank', openingBalance: 50000, closingBalance: 98351 });
    expect(result.verified.length).toBe(3);
    expect(result.reconciliation.passed).toBe(true);
  });

  it('does not override contradictory debit/credit columns with whole-row fallback', () => {
    // 1299.00 is in the Debit column but transaction is typed as credit
    const txns = [
      makeTransaction({ description: 'AMAZON INDIA PURCHASE', amount: 1299, type: 'credit', date: '2024-01-01' }),
    ];
    const result = verifyStatement(columnarRawText, txns, { kind: 'bank', openingBalance: 50000, closingBalance: 98351 });
    expect(result.verified).toHaveLength(0);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].verification.typeMatched).toBe(false);
    expect(result.rejected[0].verification.sourceFieldsContradicted).toBe(true);
  });

  it('leaves two populated monetary columns unconfirmed', () => {
    const rawText = [
      'Date||Description||Debit||Credit||Balance',
      '01/01/2024||TRANSFER||500.00||500.00||50000.00',
      '15/01/2024||SALARY CREDIT||||50000.00||100000.00',
    ].join('\n');
    const txns = [
      makeTransaction({ description: 'TRANSFER', amount: 500, type: 'debit', date: '2024-01-01' }),
    ];
    const result = verifyStatement(rawText, txns, { kind: 'bank' });
    expect(result.verified).toHaveLength(0);
    expect(result.rejected[0].verification).toMatchObject({ typeMatched: false, amountUnconfirmed: true });
  });
});

describe('verifyStatement — progressive raw text matching (fallback)', () => {
  it('uses position-based consumption for duplicate amounts in free-form text', () => {
    // Use 753 — not a substring of any balance value (avoids false matches)
    const rawText = [
      '2024-01-01 atm withdrawal 753 debit balance 49247',
      '2024-01-05 atm withdrawal 753 debit balance 48494',
    ].join('\n');
    const txns = [
      makeTransaction({ description: 'atm withdrawal', amount: 753, type: 'debit', date: '2024-01-01' }),
      makeTransaction({ description: 'atm withdrawal', amount: 753, type: 'debit', date: '2024-01-05' }),
    ];
    const result = verifyStatement(rawText, txns, { kind: 'bank' });
    expect(result.verified.length).toBe(2);
  });

  it('matches credit transaction with structural CR suffix', () => {
    const rawText = '01/15/2024 salary credit 50000.00cr balance 98701.00';
    const txn = makeTransaction({ description: 'salary credit', amount: 50000, type: 'credit', date: '2024-01-15' });
    const result = verifyStatement(rawText, [txn], { kind: 'bank' });
    expect(result.verified.length).toBe(1);
    // Structural CR suffix gives full type weight (28)
    expect(result.verified[0].confidence).toBeGreaterThanOrEqual(75);
  });

  it('matches debit transaction with structural DR suffix', () => {
    const rawText = '01/15/2024 amazon purchase 1299.00dr balance 48701.00';
    const txn = makeTransaction({ description: 'amazon purchase', amount: 1299, type: 'debit', date: '2024-01-15' });
    const result = verifyStatement(rawText, [txn], { kind: 'bank' });
    expect(result.verified.length).toBe(1);
    expect(result.verified[0].confidence).toBeGreaterThanOrEqual(75);
  });

  it('matches credit transaction with plus sign prefix', () => {
    const rawText = '01/15/2024 refund +1500.00 balance 51500.00';
    const txn = makeTransaction({ description: 'refund', amount: 1500, type: 'credit', date: '2024-01-15' });
    const result = verifyStatement(rawText, [txn], { kind: 'bank' });
    expect(result.verified.length).toBe(1);
  });

  it('matches debit transaction with minus sign prefix', () => {
    const rawText = '01/15/2024 purchase -1299.00 balance 48701.00';
    const txn = makeTransaction({ description: 'purchase', amount: 1299, type: 'debit', date: '2024-01-15' });
    const result = verifyStatement(rawText, [txn], { kind: 'bank' });
    expect(result.verified.length).toBe(1);
  });

  it('verifies transaction with keyword type evidence at reduced score', () => {
    // Keyword-only type evidence gets 14 points (vs 28 for structural)
    const rawText = '01/15/2024 amazon purchase 1299.00 debit inr balance 48701.00';
    const txn = makeTransaction({ description: 'amazon purchase', amount: 1299, type: 'debit', date: '2024-01-15' });
    const result = verifyStatement(rawText, [txn], { kind: 'bank' });
    expect(result.verified.length).toBe(1);
    // amount(34) + keyword_type(14) + date(23) = 71, + desc ≥ 15 if desc matches → ≥ 86
    expect(result.verified[0].confidence).toBeGreaterThanOrEqual(75);
  });

  it('rejects when only amount matches and no type/date/description evidence', () => {
    // Amount found in text but nothing else corroborates: no date, no type keywords, no matching description
    const rawText = 'some random text with 1500.00 and more random words without any date or type info';
    const txn = makeTransaction({ description: 'completely different merchant', amount: 1500, type: 'debit' });
    const result = verifyStatement(rawText, [txn], { kind: 'bank' });
    // amount(34) + none_type(14) = 48 < 75 → rejected
    expect(result.verified.length).toBe(0);
    expect(result.rejected.length).toBe(1);
  });

  it('leaves a row unconfirmed when date and amount match but the description does not', () => {
    const rawText = '01/15/2024 something 1299.00dr balance 48701.00';
    const txn = makeTransaction({ description: 'totally different merchant name', amount: 1299, type: 'debit', date: '2024-01-15' });
    const result = verifyStatement(rawText, [txn], { kind: 'bank' });
    expect(result.verified).toHaveLength(0);
    expect(result.rejected[0].verification.descriptionMatched).toBe(false);
  });

  it('skips consumed positions when matching multiple transactions with same amount', () => {
    // Use 753 — not a substring of any balance value (avoids false matches from toFixed(0) variant)
    const rawText = [
      '2024-01-01 atm withdrawal 753 debit balance 49247',
      '2024-01-05 atm withdrawal 753 debit balance 48494',
      '2024-01-10 atm withdrawal 753 debit balance 47741',
    ].join('\n');
    const txns = [
      makeTransaction({ description: 'atm withdrawal', amount: 753, type: 'debit', date: '2024-01-01' }),
      makeTransaction({ description: 'atm withdrawal', amount: 753, type: 'debit', date: '2024-01-05' }),
      makeTransaction({ description: 'atm withdrawal', amount: 753, type: 'debit', date: '2024-01-10' }),
    ];
    const result = verifyStatement(rawText, txns, { kind: 'bank' });
    // All three must verify — each consuming a different position
    expect(result.verified.length).toBe(3);
    expect(result.rejected.length).toBe(0);
    // Evidence anchors must be distinct (different positions consumed)
    const anchors = result.verified.map(t => t.evidenceAnchor);
    expect(new Set(anchors).size).toBe(3);
  });

  it('rejects third transaction when only two positions are available for same amount', () => {
    const rawText = [
      '2024-01-01 atm withdrawal 753 debit balance 49247',
      '2024-01-05 atm withdrawal 753 debit balance 48494',
    ].join('\n');
    const txns = [
      makeTransaction({ description: 'atm withdrawal', amount: 753, type: 'debit', date: '2024-01-01' }),
      makeTransaction({ description: 'atm withdrawal', amount: 753, type: 'debit', date: '2024-01-05' }),
      makeTransaction({ description: 'atm withdrawal', amount: 753, type: 'debit', date: '2024-01-10' }),
    ];
    const result = verifyStatement(rawText, txns, { kind: 'bank' });
    expect(result.verified.length).toBe(2);
    expect(result.rejected.length).toBe(1);
  });
});

describe('dateMatchesInText — parse-based date match', () => {
  // dateMatchesInText now parses every date token in the text via the shared dateParser and
  // compares by calendar day, instead of generating format variants and substring-searching.
  // HDFC renders dates as "dd MMM, yyyy" (comma after the month, e.g. "03 nov, 2025"); the old
  // variant matcher emitted "03 Nov 2025" and a literal includes() missed on every row, tanking
  // the verification score to 77%. Parsing handles punctuation natively. Ambiguous numeric
  // dd/MM vs MM/dd dates are resolved by the preferredOrder argument (detected once per statement).
  it('matches the HDFC "dd MMM, yyyy" shape (comma after the month)', () => {
    const txn = makeTransaction({ description: 'UPI/HARISHA R', amount: 4512, type: 'debit', date: '2025-11-03' });
    expect(dateMatchesInText('03 nov, 2025', txn)).toBe(true);
  });

  it('matches the date inside a full HDFC ||-delimited line', () => {
    const txn = makeTransaction({ description: 'UPI/HARISHA R', amount: 4512, type: 'debit', date: '2025-11-03' });
    const line = '03 nov, 2025||upi/harisha r/567304827304/paid via cred||upi-530718837102||-4,512.00||||85,605.27';
    expect(dateMatchesInText(line, txn)).toBe(true);
  });

  it('still matches the comma-less "dd MMM yyyy" form (no regression)', () => {
    const txn = makeTransaction({ description: 'x', amount: 100, type: 'debit', date: '2025-11-03' });
    expect(dateMatchesInText('03 Nov 2025', txn)).toBe(true);
  });

  it('matches numeric slash and hyphen forms', () => {
    const txn = makeTransaction({ description: 'x', amount: 100, type: 'debit', date: '2025-11-03' });
    expect(dateMatchesInText('03/11/2025', txn)).toBe(true);
    expect(dateMatchesInText('03-11-2025', txn)).toBe(true);
  });

  it('matches dotted and hyphenated-month forms the old variants missed', () => {
    const txn = makeTransaction({ description: 'x', amount: 100, type: 'debit', date: '2025-11-03' });
    expect(dateMatchesInText('03.11.2025', txn)).toBe(true);
    expect(dateMatchesInText('03-Nov-2025', txn)).toBe(true);
  });

  it('does not match a date that is absent from the text', () => {
    const txn = makeTransaction({ description: 'x', amount: 100, type: 'debit', date: '2025-11-03' });
    expect(dateMatchesInText('15 nov, 2025||some other row', txn)).toBe(false);
  });

  it('returns false when tx.date is not a valid Date', () => {
    const txn = makeTransaction({ description: 'x', amount: 100, type: 'debit', date: '2025-11-03' });
    // Simulate a corrupted date (Invalid Date instance).
    Object.defineProperty(txn, 'date', { value: new Date(NaN), writable: true });
    expect(dateMatchesInText('03 nov, 2025', txn)).toBe(false);
  });

  it('resolves ambiguous numeric dates by preferredOrder (DMY vs MDY)', () => {
    // "03/11" is ambiguous (both ≤ 12). Under DMY it is 3 Nov; under MDY it is 11 Mar.
    const nov3 = makeTransaction({ description: 'x', amount: 100, type: 'debit', date: '2025-11-03' });
    expect(dateMatchesInText('03/11/2025', nov3, 'DMY')).toBe(true);
    expect(dateMatchesInText('03/11/2025', nov3, 'MDY')).toBe(false);

    const mar11 = makeTransaction({ description: 'x', amount: 100, type: 'debit', date: '2025-03-11' });
    expect(dateMatchesInText('03/11/2025', mar11, 'MDY')).toBe(true);
    expect(dateMatchesInText('03/11/2025', mar11, 'DMY')).toBe(false);
  });

  it('matches when the transaction date is the SECOND token (value date + posting date)', () => {
    // Regression guard: a first-token-only matcher would read 03/11 and miss the 05/11 posting
    // date. extractAllDatesFromText reads every token, so the second one still matches.
    const txn = makeTransaction({ description: 'AMZN', amount: 5000, type: 'debit', date: '2025-11-05' });
    expect(dateMatchesInText('03/11/2025  05/11/2025  AMZN 5000', txn, 'DMY')).toBe(true);
  });
});

describe('verifyStatement — date-order detection is threaded to matching', () => {
  // The full statement is checked once for date order in verifyStatement, then the
  // preferredOrder is threaded through every per-transaction matcher. This guards that wiring.

  it('detects MDY from a >12 anchor and resolves an ambiguous row date as MM/DD', () => {
    // "02/13/2025" can only be MM/DD (13 is not a month) → statement is MDY. Under MDY the row
    // date "03/11/2025" is March 11; under the DMY default it would be Nov 3.
    const mar11 = makeTransaction({ description: 'store', amount: 100, type: 'debit', date: '2025-03-11' });
    const withMdyAnchor = verifyStatement(
      'opening 02/13/2025\n03/11/2025 store 100.00',
      [mar11],
      { kind: 'bank' },
    );
    expect(withMdyAnchor.verified).toHaveLength(1);
    expect(withMdyAnchor.verified[0].verification.dateMatched).toBe(true);
  });

  it('defaults to DMY when no >12 anchor is present (same row date then fails to match Mar 11)', () => {
    // Without PDF evidence the tabular default is DMY. "03/11/2025" reads as Nov 3,
    // which must NOT date-match a March-11 transaction.
    const mar11 = makeTransaction({ description: 'store', amount: 100, type: 'debit', date: '2025-03-11' });
    const dmyDefault = verifyStatement(
      'opening 01/02/2025\n03/11/2025 store 100.00',
      [mar11],
      { kind: 'bank' },
    );
    const matched = dmyDefault.verified.find((t) => t.id === mar11.id)?.verification.dateMatched;
    expect(matched).not.toBe(true);
  });
});

// ─── Row identity: sourceLine soft check ─────────────────────────────────────

describe('verifyStatement — cited source line', () => {
  const rawText = [
    'Statement of Account',          // line 1
    '',                              // line 2
    '01/01/2024 Amazon 100.00',      // line 3 — holds the amount
    '',                              // line 4
    '01/02/2024 Other Store 50.00',  // line 5 — does NOT hold 100.00
  ].join('\n');

  const meta = { kind: 'bank' as const };

  it('uses a corroborated citation without adding points for the same amount', () => {
    const withLine = makeTransaction({ description: 'Amazon', amount: 100, type: 'debit', date: '2024-01-01', sourceLine: 3 });
    const withoutLine = makeTransaction({ description: 'Amazon', amount: 100, type: 'debit', date: '2024-01-01' });

    const a = verifyStatement(rawText, [withLine], meta);
    const b = verifyStatement(rawText, [withoutLine], meta);

    const va = a.verified[0] ?? a.rejected[0];
    const vb = b.verified[0] ?? b.rejected[0];
    expect(va.confidence).toBe(vb.confidence);
    expect(va.verification.typeMatched).toBe(false);
    expect(va.verification.lineMatched).toBe(true);
    expect(vb.verification.lineMatched).toBeUndefined();
  });

  it('does not borrow a date when the citation lacks the amount', () => {
    const wrongLine = makeTransaction({ description: 'Amazon', amount: 100, type: 'debit', date: '2024-01-01', sourceLine: 5 });
    const noLine = makeTransaction({ description: 'Amazon', amount: 100, type: 'debit', date: '2024-01-01' });

    const a = verifyStatement(rawText, [wrongLine], meta);
    const b = verifyStatement(rawText, [noLine], meta);

    const va = a.verified[0] ?? a.rejected[0];
    const vb = b.verified[0] ?? b.rejected[0];
    expect(va.verification.dateCheck).toBe('unconfirmed');
    expect(vb.verification.dateMatched).toBe(true);
    expect(va.verification.lineMatched).toBeUndefined();
  });

  it('does not corroborate a citation with a matching amount but the wrong merchant', () => {
    const weak = makeTransaction({ description: 'Xyzzy Unmatched', amount: 100, type: 'debit', date: '2024-01-01' });
    const weakWithLine = makeTransaction({ description: 'Xyzzy Unmatched', amount: 100, type: 'debit', date: '2024-01-01', sourceLine: 3 });

    const withoutLine = verifyStatement(rawText, [weak], meta);
    const withLine = verifyStatement(rawText, [weakWithLine], meta);

    expect(withoutLine.rejected).toHaveLength(1);
    expect(withLine.rejected[0].verification).toMatchObject({ dateMatched: false, descriptionUnconfirmed: true });
    expect(applyVerificationReviewReasons([weakWithLine], withLine)[0].reviewReasons).toContain('description_unconfirmed');
  });

  it('treats an out-of-range sourceLine as unconfirmed', () => {
    const tx = makeTransaction({ description: 'Amazon', amount: 100, type: 'debit', date: '2024-01-01', sourceLine: 999 });
    const report = verifyStatement(rawText, [tx], meta);
    const v = report.verified[0] ?? report.rejected[0];
    expect(v.verification.lineMatched).toBeUndefined();
    expect(v.verification.dateCheck).toBe('unconfirmed');
  });

  it.each([
    'Statement\n\n15/07/2025 Example merchant 1250.00\n--- PAGE BREAK ---\n16/07/2025 Example merchant 1250.00',
    'Date||Description||Amount\n\n15/07/2025||Example merchant||1250.00\n--- PAGE BREAK ---\n16/07/2025||Example merchant||1250.00',
  ])('does not confirm a date from another occurrence of the same purchase (%s)', source => {
    const tx = makeTransaction({ date: '2025-07-16', description: 'Example merchant', amount: 1250, sourceLine: 3 });
    const correct = tx.cloneWith({ id: 'other-purchase', sourceLine: 5 });
    const report = verifyStatement(source, [tx, correct], meta);
    expect(report.verified.map(row => row.id)).toEqual([correct.id]);
    expect(report.rejected[0].verification).toMatchObject({
      lineMatched: true, amountMatched: true, descriptionMatched: true, dateMatched: false, dateCheck: 'unconfirmed',
    });
    expect(report.rejected.map(row => row.id)).toEqual([tx.id]);
  });
});

describe('verification uses the PDF extraction date convention', () => {
  it.each(['07 15 2025', '07/15/2025\n31/02/2025', '07/15/2025\n2025-01-02'])(
    'accepts 7 April and rejects 4 July with anchor %s', anchor => {
      const source = '04 07 2025 Grocery shop 123.45\n' + anchor + ' Bakery 50.00';
      const evidence = identifyStatementDateOrder(source);
      expect(evidence).toMatchObject({ kind: 'determined', order: 'MDY' });
      const check = (date: string) => verifyStatement(source, [
        makeTransaction({ description: 'Grocery shop', date, amount: 123.45 }).cloneWith({ sourceDateText: '04 07 2025' }),
      ], { kind: 'bank' }, evidence);
      expect(check('2025-04-07').verified[0]?.verification.dateMatched).toBe(true);
      expect(check('2025-07-04').rejected[0]?.verification.dateMatched).toBe(false);
    });
  it.each([['04/07/2025', ''], ['04/07/2025', '07/15/2025\n15/07/2025'], ['04.07.2025', '07/15/2025']])(
    'does not certify either reading of %s given %s', (sourceDateText, anchor) => {
      const source = sourceDateText + ' Grocery shop 123.45\n' + anchor;
      for (const date of ['2025-04-07', '2025-07-04']) {
        const tx = makeTransaction({ description: 'Grocery shop', date, amount: 123.45 }).cloneWith({ sourceDateText });
        const report = verifyStatement(source, [tx], { kind: 'bank' }, identifyStatementDateOrder(source));
        expect(report.rejected[0]?.verification.dateCheck).toBe('inconclusive');
      }
    });
  it('retains ISO timestamps through lowercasing', () => {
    const sourceDateText = '2025-04-07T12:00:00';
    const tx = makeTransaction({ description: 'Grocery shop', date: '2025-04-07', amount: 123.45 }).cloneWith({ sourceDateText });
    expect(verifyStatement(sourceDateText + ' Grocery shop 123.45', [tx], { kind: 'bank' },
      identifyStatementDateOrder(sourceDateText)).verified).toHaveLength(1);
  });
});
