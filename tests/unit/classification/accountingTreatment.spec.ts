import { describe, expect, it } from 'vitest';
import { accountingTreatment } from '@/lib/classification/accountingTreatment';
import { categoriesFor } from '@/lib/classification/subtypeCategories';
import { rolesOf } from '@/lib/analytics/routing';
import { TRANSACTION_SUB_TYPES } from '@/models/Transaction';
import { SourceType } from '@/models/SourceType';
import { TransactionType } from '@/models/TransactionType';
import { makeTransaction } from '@tests/unit/factories';

const combinations = [SourceType.Bank, SourceType.CreditCard].flatMap(sourceType =>
  [TransactionType.Debit, TransactionType.Credit].flatMap(type =>
    TRANSACTION_SUB_TYPES.flatMap(subType => categoriesFor(subType, type, sourceType).map(category =>
      ({ sourceType, type, subType, categoryId: category.id })))));

describe('accounting treatment', () => {
  // Pin the financial meaning independently of the routing and permission tables.
  const bank = SourceType.Bank;
  const card = SourceType.CreditCard;
  const debit = TransactionType.Debit;
  const credit = TransactionType.Credit;
  it.each([
    [bank, debit, 'purchase', 'groceries', 'Included in spending and bank outflow.'],
    [card, debit, 'purchase', 'groceries', 'Included in card spending. Does not affect bank cash flow.'],
    [bank, credit, 'refund', 'groceries', 'Reduces spending in this category. Included in bank inflow, not income.'],
    [card, credit, 'refund', 'groceries', 'Reduces card spending in this category. Does not affect bank cash flow or income.'],
    [bank, credit, 'rewards', 'cashback', 'Included in bank inflow, not income. Does not reduce spending.'],
    [card, credit, 'rewards', 'cashback', 'Reduces net card spending, without reducing an individual category. Does not affect bank cash flow or income.'],
    [bank, debit, 'debt', 'loans', 'Loan repayment paid. Included in bank outflow and debt payments, not spending.'],
    [bank, debit, 'investment', 'loans', 'Money lent. Included in bank outflow and investments, not spending.'],
    [bank, debit, 'investment', 'investment', 'Included in bank outflow and investments, not spending.'],
    [bank, debit, 'debt', 'cc_bill_payment', 'Included in bank outflow and debt payments, not spending. The card purchases are counted separately.'],
    [card, credit, 'debt', 'cc_bill_payment', 'Card bill payment received. Included in card activity, not spending, income or bank cash flow.'],
    [bank, debit, 'self_transfer', 'transfer', 'Transfer between your own accounts. Excluded from bank cash flow, spending and income.'],
    [bank, credit, 'self_transfer', 'transfer', 'Transfer between your own accounts. Excluded from bank cash flow, spending and income.'],
    [bank, debit, 'interest', 'interest', 'Interest paid. Included in spending and bank outflow.'],
    [bank, credit, 'interest', 'interest', 'Interest received. Included in income and bank inflow.'],
    [card, debit, 'interest', 'interest', 'Interest charged. Included in card spending. Does not affect bank cash flow.'],
    [bank, credit, 'income', 'income', 'Included in income and bank inflow.'],
  ] as const)('explains %s %s %s/%s before saving', (sourceType, type, subType, categoryId, expected) => {
    const row = makeTransaction({ sourceType, transactionSubType: 'purchase' });
    expect(accountingTreatment(row, { type, subType, categoryId })).toBe(expected);
  });

  it('requires a correction when a bank credit is labelled as an income payment in Groceries', () => {
    expect(accountingTreatment(makeTransaction(), { type: credit, subType: 'income', categoryId: 'groceries' }))
      .toMatch(/^Choose a subtype and category/);
  });

  it.each(combinations)('explains $sourceType/$type/$subType/$categoryId using central roles without mutation', selection => {
    const transaction = makeTransaction({ sourceType: selection.sourceType });
    const before = transaction.toJSON();
    const text = accountingTreatment(transaction, selection);
    const roles = rolesOf(transaction.cloneWith({ type: selection.type, transactionSubType: selection.subType, category: selection.categoryId }));
    expect(text).not.toMatch(/Select|Choose|needed to explain/);
    expect(transaction.toJSON()).toEqual(before);
    if (selection.sourceType === SourceType.CreditCard) {
      expect(text).not.toMatch(/Included in (bank|income)/);
      expect(text).toMatch(/not .*bank cash flow|Does not affect bank cash flow/);
      if (roles.includes('spend')) expect(text).toContain('Included in card spending.');
      else if (roles.includes('spendOffset')) expect(text).toContain('Reduces card spending in this category.');
      else if (roles.includes('cardCashback')) expect(text).toContain('Reduces net card spending');
      else expect(text).toContain('Included in card activity, not spending, income or bank cash flow.');
    } else {
      expect(text.includes('Included in income and bank inflow.')).toBe(roles.includes('income'));
      if (roles.includes('spend')) expect(text).toContain('Included in spending and bank outflow.');
      if (roles.includes('spendOffset')) expect(text).toContain('Reduces spending in this category.');
      if (roles.includes('debtPayment')) expect(text).toContain('bank outflow and debt payments, not spending.');
      if (roles.includes('investment')) expect(text).toContain('bank outflow and investments, not spending.');
      if (roles.includes('inflow')) expect(text).toContain('bank inflow');
      if (roles.length === 0) expect(text).toContain('Excluded from bank cash flow, spending and income.');
    }
  });

  it.each([
    ['investment', 'loans', 'Repayment of money lent.', 'Any interest within this amount is not calculated separately.'],
    ['investment', 'investment', 'Investment proceeds received.', 'Any gain within this amount is not calculated separately.'],
    ['investment', 'dividends', 'Dividends received.', 'Included in income and bank inflow.'],
    ['debt', 'loans', 'Borrowing received.', 'not income or spending.'],
  ] as const)('distinguishes bank credit %s/%s', (subType, categoryId, purpose, effect) => {
    const text = accountingTreatment(makeTransaction(), { type: TransactionType.Credit, subType, categoryId });
    expect(text).toContain(purpose);
    expect(text).toContain(effect);
  });

  it.each([
    { type: TransactionType.Credit, subType: 'purchase', categoryId: 'shopping' },
    { type: TransactionType.Debit, subType: 'debt', categoryId: 'cc_bill_payment' },
    { type: TransactionType.Credit, subType: 'income', categoryId: 'income' },
    { type: TransactionType.Debit, subType: 'charge', categoryId: 'other' },
  ] as const)('does not explain forbidden card selection $subType/$categoryId as valid', selection => {
    expect(accountingTreatment(makeTransaction({ sourceType: SourceType.CreditCard }), selection)).toMatch(/^Choose/);
  });

  it('distinguishes missing subtype, missing category and unknown source', () => {
    const transaction = makeTransaction();
    const selection = { type: TransactionType.Debit, subType: undefined, categoryId: '' };
    expect(accountingTreatment(transaction, selection)).toMatch(/^Select a subtype and category/);
    expect(accountingTreatment(transaction, { ...selection, subType: 'purchase' })).toMatch(/^Select a category/);
    Object.defineProperty(transaction, 'sourceType', { value: undefined });
    expect(accountingTreatment(transaction, selection)).toMatch(/^The bank or credit-card source is needed/);
  });
});
