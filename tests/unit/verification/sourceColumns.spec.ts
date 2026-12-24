import { describe, expect, it } from 'vitest';
import { makeTransaction } from '@tests/unit/factories';
import { verifyStatement, recheckStatementTotals } from '@/lib/verification/verificationEngine';
import { verificationChecks } from '@/lib/verification/verificationStatus';
import { applyVerificationReviewReasons, reviewFlagsAfterEdit } from '@/lib/review/reviewReasons';

function check(header: string, cells: string, amount = 500, localCurrency = 'INR', description = 'Metro Rail') {
  const tx = makeTransaction({ date: '2025-07-15', description, amount, localCurrency, sourceLine: 2, type: 'debit' });
  const report = verifyStatement('Date||Description||' + header + '\n15/07/2025||' + description + '||' + cells,
    [tx], { kind: 'bank', currency: localCurrency });
  return { report, flags: applyVerificationReviewReasons([tx], report)[0].reviewReasons };
}

describe('PDF source checks', () => {
  it.each([
    ['Debit||Balance', '100||500'], ['Amount||Ref', '12@34||500'],
    ['Foreign Amount||Billed Amount', '500||3500'], ['Amount||Amount', '500||3500'],
    ['Amount (INR)||Balance', '100||500'], ['Debit||Credit', '500||500'],
  ])('does not certify unrelated or ambiguous money in %s', (header, cells) => {
    const { report, flags } = check(header, cells);
    expect(report.rejected[0]?.verification.amountMatched).toBe(false);
    expect(flags).toContain('amount_unconfirmed');
    expect(flags).not.toContain('date_unchecked');
  });
  it('recognizes the billed column even when foreign money comes first', () => {
    expect(check('Foreign Amount||Billed Amount', '20||500').report.verified[0]?.evidenceAnchor).toBe(0);
  });
  it.each(['Dr/Cr','Cr/Dr','DR_CR','Credit/Debit','Debit/Credit','Type'])('reads %s as type', heading => {
    expect(check('Amount||' + heading,'500||CR').flags).toContain('possible_direction_mismatch');
    expect(check('Amount||' + heading,'500||DR').report.verified[0]?.verification.typeMatched).toBe(true);
  });
  it.each(['BP','ΑΘΗΝΑ','東京駅売店','दुकान'])('preserves the complete description %s', description => {
    expect(check('Debit','500',500,'INR',description).report.verified).toHaveLength(1);
  });
  it.each([6,7,8])('keeps both source checks with %i earlier rows', count => {
    const tx = [0,1].map(i => makeTransaction({ id: String(i), date: '2025-07-15', amount: 25,
      description: 'Metro Rail', sourceLine: count + 2 + i }));
    const source = ['Date||Description||Debit', ...Array(count).fill('14/07/2025||Coffee||10'),
      '15/07/2025||Metro Rail||25','15/07/2025||Metro Rail||25'].join('\n');
    const result = verifyStatement(source,tx,{kind:'bank'});
    expect(result.verified.map(r => r.id)).toEqual(['0','1']);
    expect(result.duplicates.map(r => r.id)).toEqual(['1']);
    const wrong = verifyStatement(source.replace(/Metro Rail\|\|25$/, 'Other shop||25'),tx,{kind:'bank'});
    expect(wrong.rejected[0]?.verification.descriptionMatched).toBe(false);
    expect(wrong.duplicates).toHaveLength(1);
  });
  it.each([['INR',500,'500.01'],['USD',500,'500.01'],['JPY',500,'500.1'],['KWD',500.001,'500.009'],
    ['USD',500.001,'500.001']] as const)('rejects unsupported precision or a different %s amount', (code,amount,cell) => {
    expect(check('Debit',cell,amount,code).report.verified).toHaveLength(0);
  });
  it.each(['import', 'saved'] as const)('clears only the corrected source field in %s', context => {
    const tx = makeTransaction({ amount: 100, description: 'Metro Rail',
      reviewReasons: ['amount_unconfirmed', 'description_unconfirmed', 'date_unchecked'] });
    const fields = { date: tx.date, type: tx.type, category: tx.category.id,
      transactionSubType: tx.transactionSubType, dismissedReviewReasons: [] };
    expect(reviewFlagsAfterEdit(tx, { ...fields, amount: 125 }, context).flags.reviewReasons)
      .toEqual(['description_unconfirmed', 'date_unchecked']);
    expect(reviewFlagsAfterEdit(tx, { ...fields, description: 'Metro' }, context).flags.reviewReasons)
      .toEqual(['amount_unconfirmed', 'date_unchecked']);
  });
  it.each([['JPY', 1], ['INR', 0.01], ['USD', 0.01], ['KWD', 0.001]] as const)(
    'rejects one minor unit in %s at import and recheck', (currency, step) => {
      const rows = [makeTransaction({ amount: 100, localCurrency: currency, type: 'debit' })];
      const card = { kind: 'credit_card' as const, currency, previousBalance: 0, paymentsReceived: 0,
        purchasesAndCharges: 100, totalDue: 100 };
      const bank = { kind: 'bank' as const, currency, openingBalance: 200, closingBalance: 100 };
      for (const meta of [bank, card]) {
        const good = verifyStatement('', rows, meta);
        expect(verificationChecks(good).passed).toBe(true);
        const changed = meta.kind === 'bank' ? { ...bank, closingBalance: 100 - step }
          : { ...card, totalDue: 100 + step, purchasesAndCharges: 100 + step };
        for (const bad of [verifyStatement('', rows, changed), recheckStatementTotals(rows, changed, good)]) {
          expect(bad.reconciliation.difference).toBe(step);
          expect(verificationChecks(bad).balance).toBe('mismatch');
          if (meta.kind === 'credit_card') expect(verificationChecks(bad).transactions).toBe('mismatch');
        }
      }
      const credit = verifyStatement('', rows, { ...card, paymentsReceived: step });
      expect(verificationChecks(credit).transactions).toBe('mismatch');
    });
  it('uses the exact statement equation to distinguish a separately billed small fee', () => {
    const rows = [makeTransaction({ amount: 100 }), makeTransaction({ amount: 0.01 })];
    const result = verifyStatement('', rows, { kind: 'credit_card', previousBalance: 0, totalDue: 100.01,
      purchasesAndCharges: 100, otherCharges: 0.01, paymentsReceived: 0 });
    expect(result.ccAggregate?.transactionSums.statementDebits).toBe(100.01);
    expect(verificationChecks(result).passed).toBe(true);
  });
  it('rejects the previous one and ten unit limits during the initial check and recheck', () => {
    const meta = {kind:'credit_card' as const, currency:'USD', previousBalance:0, totalDue:127.01,
      purchasesAndCharges:118.01, paymentsReceived:0};
    const tx = [makeTransaction({amount:128.01, localCurrency:'USD'})];
    const result = verifyStatement('',tx,meta);
    for (const r of [result,recheckStatementTotals(tx,meta,result)]) {
      expect(verificationChecks(r)).toMatchObject({balance:'mismatch',transactions:'mismatch'});
    }
  });
});
