import { describe, expect, it } from 'vitest';
import { verifyStatement } from '@/lib/verification/verificationEngine';
import { applyVerificationReviewReasons } from '@/lib/review/reviewReasons';
import { makeTransaction } from '@tests/unit/factories';
import { SourceType } from '@/models/SourceType';

const cases = [
  { description: 'Synthetic merchant', amount: '100.00 CR', type: 'debit' as const },
  { description: 'Synthetic merchant', amount: '100.00 DR', type: 'credit' as const },
  { description: 'Bill payment received', amount: '100.00 DR', type: 'credit' as const },
  { description: 'Purchase paid', amount: '100.00 CR', type: 'debit' as const },
];

describe('A-12 explicit cash-direction contradictions', () => {
  it.each(cases.flatMap(row => [undefined, 1].map(sourceLine => ({ ...row, sourceLine }))))(
    'rejects $type against $amount with sourceLine=$sourceLine', ({ description, amount, type, sourceLine }) => {
      const row = makeTransaction({ date: '2025-11-02', description, amount: 100, type, sourceLine,
        sourceType: SourceType.CreditCard });
      const report = verifyStatement(`2025-11-02 ${description} ${amount}`, [row], { kind: 'credit_card' });
      expect(report.verified).toHaveLength(0);
      expect(report.rejected).toHaveLength(1);
      expect(report.rejected[0].confidence).toBeLessThan(75);
      expect(report.rejected[0].verification).toMatchObject({
        typeMatched: false, sourceFieldsContradicted: true,
      });
      expect(report.rejected[0].verification.lineMatched).not.toBe(true);
      expect(applyVerificationReviewReasons([row], report)[0].reviewReasons).toContain('possible_direction_mismatch');
    });

  it('does not let a larger reference number supply a matching CR suffix', () => {
    const row = makeTransaction({ date: '2025-11-02', description: 'Merchant ref', amount: 100,
      type: 'credit', sourceLine: 1 });
    const report = verifyStatement('2025-11-02 Merchant ref 1100CR cash 100.00 DR', [row], { kind: 'bank' });
    expect(report.verified).toHaveLength(0);
    expect(report.rejected[0].verification.sourceFieldsContradicted).toBe(true);
  });

  it('does not use equally valued reward points to override an explicit cash marker', () => {
    const row = makeTransaction({ date: '2025-11-02', description: 'Merchant points', amount: 100,
      type: 'debit', sourceLine: 1 });
    const report = verifyStatement('2025-11-02 Merchant points -100.00 | cash 100.00 CR', [row], { kind: 'bank' });
    expect(report.verified).toHaveLength(0);
    expect(report.rejected[0].verification.sourceFieldsContradicted).toBe(true);
  });

  it.each(['debit', 'credit'] as const)('keeps a valid %s marker despite ambient opposite words', type => {
    const description = type === 'debit' ? 'Credit card refund service' : 'Bill payment received';
    const suffix = type === 'debit' ? 'DR' : 'CR';
    const row = makeTransaction({ date: '2025-11-02', description, amount: 100, type, sourceLine: 1 });
    const report = verifyStatement(`2025-11-02 ${description} 100.00 ${suffix}`, [row], { kind: 'bank' });
    expect(report.verified).toHaveLength(1);
    expect(report.verified[0].verification.typeMatched).toBe(true);
  });

  it('keeps an unmarked row when another transaction has the same amount and a CR marker', () => {
    const row = makeTransaction({ date: '2025-11-02', description: 'Target merchant', amount: 100, type: 'debit' });
    const report = verifyStatement('2025-11-02 Target merchant 100.00\n2025-11-03 Different merchant 100.00 CR',
      [row], { kind: 'bank' });
    expect(report.verified).toHaveLength(1);
    expect(report.verified[0].verification.sourceFieldsContradicted).not.toBe(true);
  });

  it.each([
    '2025-11-03 Different merchant 100.00 DR',
    '2025-11-02 Different merchant 100.00 DR',
  ])('does not rescue a contradicted row using an unrelated same-amount transaction: %s', other => {
    const row = makeTransaction({ date: '2025-11-02', description: 'Target merchant', amount: 100,
      type: 'debit', sourceLine: 1 });
    const report = verifyStatement(`2025-11-02 Target merchant 100.00 CR\n${other}`, [row], { kind: 'bank' });
    expect(report.verified).toHaveLength(0);
    expect(report.rejected[0].verification.sourceFieldsContradicted).toBe(true);
  });

  it.each(['debit', 'credit'] as const)('does not guess %s from opposing same-amount raw markers', type => {
    const row = makeTransaction({ date: '2025-11-02', description: 'Payment received', amount: 100, type });
    const report = verifyStatement('2025-11-02 Payment received 100.00 CR and 100.00 DR', [row], { kind: 'bank' });
    const result = [...report.verified, ...report.rejected][0];
    expect(result.verification.typeMatched).toBe(false);
    expect(result.verification.sourceFieldsContradicted).not.toBe(true);
  });

  it.each(['debit', 'credit'] as const)('preserves rejection of opposing structured %s columns', type => {
    const row = makeTransaction({ date: '2025-11-02', description: 'Synthetic merchant', amount: 100,
      type, sourceLine: 2 });
    const amounts = type === 'debit' ? '||100.00' : '100.00||';
    const report = verifyStatement(`Date||Description||Debit||Credit\n2025-11-02||Synthetic merchant||${amounts}`,
      [row], { kind: 'bank' });
    expect(report.verified).toHaveLength(0);
    expect(report.rejected[0].verification.sourceFieldsContradicted).toBe(true);
    expect(report.rejected[0].verification.lineMatched).not.toBe(true);
  });

  it.each(['100.00', '100.00 CRAB', '-100.00'])(
    'does not manufacture a contradiction for marker-free or unsupported suffix text: %s', amount => {
      const row = makeTransaction({ date: '2025-11-02', description: 'Synthetic merchant', amount: 100,
        type: 'debit', sourceLine: 1 });
      const report = verifyStatement(`2025-11-02 Synthetic merchant ${amount}`, [row], { kind: 'bank' });
      expect(report.verified).toHaveLength(1);
      expect(report.verified[0].verification.sourceFieldsContradicted).not.toBe(true);
      expect(report.verified[0].verification.lineMatched).toBe(true);
    });
});
