import { expect, it } from 'vitest';
import { SourceType } from '@/models/SourceType';
import { makeTransaction } from '@tests/unit/factories';
import { validateCCSummary } from '@/lib/verification/validationEngine';
import { validateCCCrossSection } from '@/lib/verification/mergeEngine';
import { verifyStatement, type StatementMeta } from '@/lib/verification/verificationEngine';

const base = { kind: 'credit_card', purchasesAndCharges: 45, previousBalance: 0, paymentsReceived: 0, totalDue: 50 } as const;
function compare(fields: Partial<Extract<StatementMeta, { kind: 'credit_card' }>>, amount = 50, code = 'INR') {
  const rows = [makeTransaction({ date: '2025-11-11', type: 'debit', description: 'Example purchase',
    amount: 45, sourceType: SourceType.CreditCard, localCurrency: code, currency: { code, name: code, symbol: code } })];
  if (amount > 45) rows.push(makeTransaction({ date: '2025-11-12', type: 'debit', description: 'Charge',
    amount: Number((amount - 45).toFixed(3)), sourceType: SourceType.CreditCard, localCurrency: code, currency: { code, name: code, symbol: code } }));
  return verifyStatement(rows.map(row => row.description + ' ' + row.amount).join('\n'), rows,
    { ...base, currency: code, ...fields }).ccAggregate;
}

it.each([-1, '5 INR', false, Infinity, {}, []])('rejects invalid combined charges %j', financeCharges => {
  expect(validateCCSummary({ financeCharges }).valid).toBe(false);
});

it('preserves the combined figure without inventing interest or a fee breakdown', () => {
  const result = validateCCSummary({ ...base, financeCharges: 5 });
  expect(result.data).toMatchObject({ financeCharges: 5, interestCharged: null, otherCharges: null, lateFee: null });
  expect(validateCCSummary({}).data?.financeCharges).toBeUndefined();
  expect(validateCCSummary({ financeCharges: 0 }).data?.financeCharges).toBe(0);
});

it.each([
  { financeCharges: 5 }, { interestCharged: 5 }, { financeCharges: 5, interestCharged: 3, lateFee: 2 },
  { financeCharges: 5, purchasesAndCharges: 50 }, { financeCharges: 0, purchasesAndCharges: 50 },
  { purchasesAndCharges: 50 }, { financeCharges: 0, otherCharges: 5 },
])('counts each amount once for %j', fields => {
  expect(compare(fields)).toMatchObject({ transactionSums: { passed: true, statementDebits: 50 },
    statementTotals: { passed: true } });
});

it('still detects a missing fee transaction', () => {
  expect(compare({ financeCharges: 5 }, 45)?.transactionSums).toMatchObject({
    passed: false, statementDebits: 50, totalDebits: 45,
  });
});

it.each([{ interestCharged: 2 }, { previousBalance: undefined }, { totalDue: 55 }])(
  'does not infer overlap from matching transaction totals %j', fields => {
    expect(compare({ financeCharges: 5, ...fields })?.transactionSums).toMatchObject({
      passed: false, statementDebits: undefined, comparisonIssue: expect.stringContaining('unconfirmed'),
    });
  });

it('respects currency precision even for a single minor unit', () => {
  const fields = { financeCharges: 0.001, totalDue: 45.001 };
  expect(compare(fields, 45.001, 'KWD')?.transactionSums.passed).toBe(true);
  expect(compare(fields, 45.001, 'JPY')?.transactionSums.passed).toBe(false);
  expect(compare({ financeCharges: 1, totalDue: 46 }, 46, 'JPY')?.transactionSums.passed).toBe(true);
});

it('keeps the early extraction warning consistent with Review when charges are additional', () => {
  const summary = validateCCSummary({ ...base, purchasesAndCharges: 35, financeCharges: 15 }).data;
  if (!summary) throw new Error('Expected a valid summary');
  const row = { date: '2025-11-11', type: 'debit' as const, description: 'Example purchase', amount: 35 };
  expect(validateCCCrossSection(summary, [row, { ...row, description: 'Charge', amount: 15 }])).toEqual([]);
  expect(validateCCCrossSection(summary, [row])).toEqual([expect.stringContaining('summary debits (50)')]);
});
