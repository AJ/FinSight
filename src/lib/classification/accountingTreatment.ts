import type { Transaction, TransactionSubType } from '@/models/Transaction';
import { TransactionType } from '@/models/TransactionType';
import { SourceType } from '@/models/SourceType';
import { rolesOf } from '@/lib/analytics/routing';
import { isValidCombo } from './subtypeCategories';

export interface AccountingSelection {
  type: TransactionType;
  subType: TransactionSubType | undefined;
  categoryId: string;
}

/** Explain live, validated choices; central roles remain the accounting authority. */
export function accountingTreatment(transaction: Transaction, selection: AccountingSelection): string {
  const { type, subType, categoryId } = selection;
  const source = transaction.sourceType;
  if (source !== SourceType.Bank && source !== SourceType.CreditCard) {
    return 'The bank or credit-card source is needed to explain this transaction’s totals.';
  }
  if (!subType) return 'Select a subtype and category to see how this transaction affects totals.';
  if (!categoryId) return 'Select a category to see how this transaction affects totals.';
  if (!isValidCombo(subType, categoryId, type, source)) {
    return 'Choose a subtype and category allowed for this transaction’s source and debit/credit type.';
  }

  const roles = rolesOf(transaction.cloneWith({ type, transactionSubType: subType, category: categoryId }));
  const has = (role: typeof roles[number]) => roles.includes(role);
  if (source === SourceType.CreditCard) {
    if (has('spend')) {
      const purpose = subType === 'interest' ? 'Interest charged. ' : subType === 'withdrawal' ? 'Card cash advance. ' : '';
      return `${purpose}Included in card spending. Does not affect bank cash flow.`;
    }
    if (has('spendOffset')) return 'Reduces card spending in this category. Does not affect bank cash flow or income.';
    if (has('cardCashback')) return 'Reduces net card spending, without reducing an individual category. Does not affect bank cash flow or income.';
    const purpose = has('cardPayment') ? 'Card bill payment received. ' : '';
    return `${purpose}Included in card activity, not spending, income or bank cash flow.`;
  }

  if (has('spend')) {
    const purpose = subType === 'interest' ? 'Interest paid. ' : subType === 'withdrawal' ? 'Cash withdrawn. ' : '';
    return `${purpose}Included in spending and bank outflow.`;
  }
  if (has('spendOffset')) return 'Reduces spending in this category. Included in bank inflow, not income.';
  if (has('income')) {
    const purpose = categoryId === 'dividends' ? 'Dividends received. ' : subType === 'interest' ? 'Interest received. ' : '';
    return `${purpose}Included in income and bank inflow.`;
  }
  if (has('bankCashback')) return 'Included in bank inflow, not income. Does not reduce spending.';
  if (has('borrowingReceived')) return 'Borrowing received. Included in bank inflow, not income or spending.';
  if (has('debtPayment')) {
    return categoryId === 'cc_bill_payment'
      ? 'Included in bank outflow and debt payments, not spending. The card purchases are counted separately.'
      : 'Loan repayment paid. Included in bank outflow and debt payments, not spending.';
  }
  if (has('investment')) {
    return `${categoryId === 'loans' ? 'Money lent. ' : ''}Included in bank outflow and investments, not spending.`;
  }
  if (has('inflow') && subType === 'investment') {
    return categoryId === 'loans'
      ? 'Repayment of money lent. Included in bank inflow, not income or spending. Any interest within this amount is not calculated separately.'
      : 'Investment proceeds received. Included in bank inflow, not income or spending. Any gain within this amount is not calculated separately.';
  }
  if (has('inflow')) return 'Included in bank inflow, not spending or income.';
  if (has('outflow')) return 'Included in bank outflow, not spending or income.';
  return 'Transfer between your own accounts. Excluded from bank cash flow, spending and income.';
}
