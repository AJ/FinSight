import { describe, it, expect } from 'vitest';
import { rolesOf, hasRole, isExcludedRole, spendingContributionOf, receiptContributionOf } from '@/lib/analytics/routing';
import { makeTransaction, makeCategory } from '@tests/unit/factories';
import { SourceType, TransactionType } from '@/types';
import { TRANSACTION_SUB_TYPES, type TransactionSubType } from '@/models/Transaction';

// Keep categories explicit and independent of the production permissions table.
const exampleCategory: Record<TransactionSubType, string> = {
  purchase: 'shopping', bank_charge: 'fees', charge: 'taxes', refund: 'shopping',
  income: 'income', interest: 'interest', rewards: 'cashback', withdrawal: 'cash_withdrawal',
  debt: 'loans', investment: 'investment', self_transfer: 'transfer', adjustment: 'adjustment',
};
const example = (sourceType: SourceType, type: TransactionType) =>
  (transactionSubType: TransactionSubType, category = exampleCategory[transactionSubType]) =>
    makeTransaction({ type, transactionSubType, sourceType, category: makeCategory(category) });
const bankDebit = example(SourceType.Bank, TransactionType.Debit);
const bankCredit = example(SourceType.Bank, TransactionType.Credit);
const ccDebit = example(SourceType.CreditCard, TransactionType.Debit);
const ccCredit = example(SourceType.CreditCard, TransactionType.Credit);

describe('rolesOf — bank', () => {
  it('purchase/bank_charge/charge debit → outflow + spend', () => {
    for (const sub of ['purchase', 'bank_charge', 'charge'] as const) {
      expect(rolesOf(bankDebit(sub))).toEqual(['outflow', 'spend']);
    }
  });

  it('invalid purchase/bank_charge/charge credits do not become refund offsets', () => {
    for (const sub of ['purchase', 'bank_charge', 'charge'] as const) {
      expect(rolesOf(bankCredit(sub))).toEqual([]);
    }
  });

  it('income/interest credit → inflow', () => {
    for (const sub of ['income', 'interest'] as const) {
      expect(rolesOf(bankCredit(sub))).toEqual(['inflow', 'income']);
    }
  });

  it('bank cashback is inflow but not identified income or a spending offset', () => {
    const r = rolesOf(bankCredit('rewards'));
    expect(r).toEqual(['inflow', 'bankCashback']);
  });

  it('debt debit → outflow + debtPayment (paying a bill is cash out AND a debt payment)', () => {
    for (const category of ['loans', 'cc_bill_payment']) {
      expect(rolesOf(bankDebit('debt', category))).toEqual(['outflow', 'debtPayment']);
    }
  });

  it('loan disbursement is borrowing and inflow, without income', () => {
    expect(rolesOf(bankCredit('debt'))).toEqual(['inflow', 'borrowingReceived']);
  });

  it('does not infer cashback, borrowing, payment or earnings from mismatched Shopping rows', () => {
    for (const sub of ['rewards', 'debt', 'income', 'interest'] as const) {
      expect(rolesOf(bankCredit(sub, 'shopping'))).toEqual(['inflow']);
    }
    expect(rolesOf(ccCredit('debt', 'shopping'))).toEqual([]);
  });

  it('investment debit → outflow + investment', () => {
    expect(rolesOf(bankDebit('investment'))).toEqual(['outflow', 'investment']);
    expect(rolesOf(bankDebit('investment', 'loans'))).toEqual(['outflow', 'investment']);
  });

  it('investment credit (maturity/redemption) → inflow, NOT investment', () => {
    // Cash returning from an asset is money in. Tagging it 'investment' would hide it from net
    // cash flow and make the earlier investment read as a permanent loss.
    const r = rolesOf(bankCredit('investment'));
    expect(r).toContain('inflow');
    expect(r).not.toContain('investment');
  });

  it('withdrawal debit is outflow and spending; own-account transfers remain excluded', () => {
    expect(rolesOf(bankDebit('withdrawal'))).toEqual(['outflow', 'spend']);
    expect(rolesOf(bankDebit('self_transfer'))).toEqual([]);
  });

  it('refund credit is inflow and a spending offset, while invalid refund debits contribute nothing', () => {
    expect(rolesOf(bankCredit('refund'))).toEqual(['inflow', 'spendOffset']);
    expect(rolesOf(bankDebit('refund'))).toEqual([]);
  });

  it('debit interest is outflow and spending', () => {
    expect(rolesOf(bankDebit('interest'))).toEqual(['outflow', 'spend']);
  });

  it.each([['income', 'income'], ['interest', 'interest'], ['investment', 'dividends']])(
    'counts bank credit %s/%s as identified income, using all four classification fields', (subtype, category) => {
      const txn = makeTransaction({ type: 'credit', transactionSubType: subtype, sourceType: SourceType.Bank, category: makeCategory(category) });
      expect(rolesOf(txn)).toEqual(['inflow', 'income']);
      expect(rolesOf(txn.cloneWith({ sourceType: SourceType.CreditCard }))).not.toContain('income');
      expect(rolesOf(txn.cloneWith({ type: TransactionType.Debit }))).not.toContain('income');
      expect(rolesOf(txn.cloneWith({ category: 'shopping' }))).not.toContain('income');
    },
  );

  it.each(['investment', 'loans'])('whole investment/%s receipts are inflow, not earnings', category => {
    const txn = makeTransaction({ type: 'credit', transactionSubType: 'investment', sourceType: SourceType.Bank, category: makeCategory(category) });
    expect(rolesOf(txn)).toEqual(['inflow']);
  });

  it('adjustment debit → outflow; credit → inflow (direction-driven)', () => {
    expect(rolesOf(bankDebit('adjustment'))).toContain('outflow');
    expect(rolesOf(bankCredit('adjustment'))).toContain('inflow');
  });
});

describe('rolesOf — credit card (a liability account)', () => {
  it('purchase debit → spend ONLY, not outflow (this is the double-count fix)', () => {
    const r = rolesOf(ccDebit('purchase'));
    expect(r).toContain('spend');
    expect(r).not.toContain('outflow');
  });

  it('bank_charge/charge debit → spend (a fee grows the bill, captured by statement totalDue)', () => {
    for (const sub of ['bank_charge', 'charge'] as const) {
      expect(rolesOf(ccDebit(sub))).toContain('spend');
      expect(rolesOf(ccDebit(sub))).not.toContain('outflow');
    }
  });

  it('cash advance (withdrawal debit) → spend', () => {
    expect(rolesOf(ccDebit('withdrawal'))).toContain('spend');
  });

  it('generic adjustments in either direction are not spending', () => {
    expect(rolesOf(ccDebit('adjustment'))).toEqual([]);
    expect(rolesOf(ccCredit('adjustment'))).toEqual([]);
  });

  it('identifies only bill payments as card payments and excludes both from spending', () => {
    expect(rolesOf(ccCredit('debt', 'cc_bill_payment'))).toEqual(['cardPayment']);
    expect(rolesOf(ccCredit('debt'))).toEqual([]);
  });

  it('card receipts do not offset bank outflow', () => {
    for (const sub of ['income', 'interest', 'adjustment'] as const) {
      expect(rolesOf(ccCredit(sub))).toEqual([]);
    }
  });

  it('card cashback reduces spending, not bank flow or category spending', () => {
    expect(rolesOf(ccCredit('rewards'))).toEqual(['cardCashback']);
    expect(rolesOf(ccDebit('rewards'))).toEqual([]);
  });

  it('separately recorded debit interest is spending', () => {
    expect(rolesOf(ccDebit('interest'))).toEqual(['spend']);
  });

  it('invalid purchase/charge credits and refund debits are not inferred refunds', () => {
    for (const subtype of ['purchase', 'bank_charge', 'charge'] as const) {
      expect(rolesOf(ccCredit(subtype))).toEqual([]);
    }
    expect(rolesOf(ccDebit('refund'))).toEqual([]);
  });

  it('no card subtype or direction contributes to bank cash-flow metrics', () => {
    const bankRoles = ['inflow', 'income', 'outflow', 'investment', 'debtPayment'];
    for (const sub of TRANSACTION_SUB_TYPES) {
      for (const transaction of [ccDebit(sub), ccCredit(sub)]) {
        expect(rolesOf(transaction).filter(role => bankRoles.includes(role)), sub).toEqual([]);
      }
    }
  });

  it('refund credit → spendOffset only (the original card purchase was spend, never outflow, so its refund offsets spend)', () => {
    expect(rolesOf(ccCredit('refund'))).toEqual(['spendOffset']);
  });
});

describe('spendingContributionOf', () => {
  it('separates purchases, refunds and cashback without mutating classification', () => {
    for (const [transaction, expected] of [
      [ccDebit('purchase'), { grossSpend: 100, spendRefunds: 0, cardCashback: 0 }],
      [ccCredit('refund'), { grossSpend: 0, spendRefunds: 100, cardCashback: 0 }],
      [ccCredit('rewards'), { grossSpend: 0, spendRefunds: 0, cardCashback: 100 }],
      [bankCredit('rewards'), { grossSpend: 0, spendRefunds: 0, cardCashback: 0 }],
    ] as const) {
      const row = transaction.cloneWith({ amount: 100 });
      const before = row.toJSON();
      expect(spendingContributionOf(row)).toEqual(expected);
      expect(row.toJSON()).toEqual(before);
    }
  });
});

describe('rolesOf — edges & authority', () => {
  it.each([undefined, null, 'unknown'])('never treats invalid type %s as a credit', type => {
    for (const source of [bankCredit, ccCredit]) {
      for (const subtype of TRANSACTION_SUB_TYPES) {
        const row = source(subtype);
        Object.defineProperty(row, 'type', { value: type });
        expect(rolesOf(row), row.sourceType + '/' + subtype).toEqual([]);
        expect(spendingContributionOf(row)).toEqual({ grossSpend: 0, spendRefunds: 0, cardCashback: 0 });
        expect(receiptContributionOf(row)).toEqual({ borrowingReceived: 0, bankCashback: 0 });
      }
    }
  });
  it.each([undefined, null, 'unknown'])('does not assume bank routing for source %s', source => {
    for (const transaction of [bankDebit('purchase'), bankCredit('income')]) {
      Object.defineProperty(transaction, 'sourceType', { value: source });
      expect(rolesOf(transaction)).toEqual([]);
    }
  });

  it('a missing subtype → empty role set (an unclassified row is safely excluded, not a crash)', () => {
    const t = makeTransaction({ type: 'debit', transactionSubType: 'purchase' });
    Object.defineProperty(t, 'transactionSubType', { value: undefined, writable: true });
    expect(rolesOf(t)).toEqual([]);
  });

  it('throws on a non-canonical subtype (no silent fallthrough to a wrong role set)', () => {
    // A hallucinated/raw value that escaped normalization would be a contract violation.
    const t = makeTransaction({ type: 'debit', transactionSubType: 'not_a_real_subtype' });
    expect(() => rolesOf(t)).toThrow(/Unknown transaction subtype/);
  });

  it('changing a purchase category does not turn it into income', () => {
    const asGrocery = makeTransaction({ type: 'debit', transactionSubType: 'purchase', category: makeCategory('groceries') });
    const asIncome = makeTransaction({ type: 'debit', transactionSubType: 'purchase', category: makeCategory('income') });
    expect(rolesOf(asGrocery)).toEqual(rolesOf(asIncome));
  });
});

describe('receipt contributor roles', () => {
  it('reports only bank borrowing and bank cashback as receipt details', () => {
    for (const [row, borrowingReceived, bankCashback] of [
      [bankCredit('debt'), 123.45, 0], [bankCredit('rewards'), 0, 123.45],
      [bankDebit('debt'), 0, 0], [bankCredit('investment', 'loans'), 0, 0],
      [bankCredit('income'), 0, 0], [ccCredit('rewards'), 0, 0],
      [ccCredit('debt', 'cc_bill_payment'), 0, 0],
    ] as const) {
      expect(receiptContributionOf(row.cloneWith({ amount: 123.45 }))).toEqual({ borrowingReceived, bankCashback });
    }
  });
  it('preserves flow/spending exclusion styling for card bill payments', () => {
    const payment = makeTransaction({ type: 'credit', sourceType: SourceType.CreditCard, transactionSubType: 'debt', category: makeCategory('cc_bill_payment'), amount: 0 });
    expect(rolesOf(payment)).toEqual(['cardPayment']);
    expect(isExcludedRole(payment)).toBe(true);
  });
  it('identifies receipt contributors even when an amount cannot be summed', () => {
    const loan = makeTransaction({ type: 'credit', sourceType: SourceType.Bank, transactionSubType: 'debt', category: makeCategory('loans'), amount: NaN });
    expect(rolesOf(loan)).toEqual(['inflow', 'borrowingReceived']);
    expect(isExcludedRole(loan)).toBe(false);
    const cashback = makeTransaction({ type: 'credit', sourceType: SourceType.Bank, transactionSubType: 'rewards', category: makeCategory('cashback'), amount: 0 });
    expect(rolesOf(cashback)).toEqual(['inflow', 'bankCashback']);
  });
});

describe('hasRole / isExcludedRole', () => {
  it('hasRole returns true for a carried role, false otherwise', () => {
    const t = bankDebit('purchase');
    expect(hasRole(t, 'spend')).toBe(true);
    expect(hasRole(t, 'outflow')).toBe(true);
    expect(hasRole(t, 'inflow')).toBe(false);
  });

  it('excludes transfers and card payments from spending and bank flow styling', () => {
    expect(isExcludedRole(ccCredit('debt', 'cc_bill_payment'))).toBe(true);
    expect(isExcludedRole(bankDebit('self_transfer'))).toBe(true);
    expect(isExcludedRole(bankDebit('withdrawal'))).toBe(false);
    expect(isExcludedRole(bankDebit('purchase'))).toBe(false);
  });
});
