import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeReviewImport } from '@/lib/pipelines/postReviewPipeline';
import { reviewSessionRepository } from '@/lib/review/reviewSessionRepository';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { useMerchantRuleStore } from '@/lib/store/merchantRuleStore';
import { CategorizedBy, SourceType } from '@/types';
import type { Summary } from '@/lib/parsers/extractSummary';
import { makeCategory, makeTransaction } from '@tests/unit/factories';

const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
type Source = SourceType.Bank | SourceType.CreditCard;
const today = new Date(2026, 9, 22, 12);
const bankFields = ['statementDate', 'statementPeriodStart', 'statementPeriodEnd', 'closingBalanceDate'];
const cases = [SourceType.Bank, SourceType.CreditCard].flatMap(source =>
  (source === SourceType.Bank ? bankFields : bankFields.slice(0, 3)).map(field => ({ source, field })));

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(today); vi.clearAllMocks(); sessionStorage.clear();
  useTransactionStore.setState({ transactions: [], bankSummaries: [] });
  useCreditCardStore.setState({ statements: [] });
  useMerchantRuleStore.setState({ rules: [] });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); sessionStorage.clear(); });

function summary(source: Source): Summary {
  const dates = { statementDate: '2026-10-22', statementPeriodStart: '2026-10-01', statementPeriodEnd: '2026-10-21' };
  return source === SourceType.Bank ? { ...dates, closingBalanceDate: '2026-10-21', accountNumber: null,
    accountHolderName: null, bankName: 'Example', accountType: null, openingBalance: 100, closingBalance: 90 }
    : { ...dates, paymentDueDate: '2026-11-05', cardIssuer: 'Example', cardLastFour: '1234', cardHolder: null,
      totalDue: 100, minimumDue: 10, creditLimit: 1000, availableCredit: 900, previousBalance: 0,
      paymentsReceived: 0, purchasesAndCharges: 100, interestCharged: null, lateFee: null,
      otherCharges: null, cashbackEarned: null, rewardPoints: null };
}
function stage(source: Source, supplied: Summary) {
  const row = makeTransaction({ sourceType: source, category: makeCategory('groceries'),
    transactionSubType: 'purchase', categorizedBy: CategorizedBy.Manual, date: new Date(2026, 9, 21) });
  reviewSessionRepository.save({ transactions: [row], currency: INR, format: 'pdf', statementType: source,
    fileName: 'synthetic.pdf', parseDate: new Date(2026, 9, 21), statementSummary: supplied, warnings: [] });
  return row;
}
function dependencies() {
  return { addTransactions: vi.fn(useTransactionStore.getState().addTransactions),
    addBankSummary: vi.fn(useTransactionStore.getState().addBankSummary),
    addCreditCardStatement: vi.fn(useCreditCardStore.getState().addStatement) };
}

describe('final summary date save boundary', () => {
  it.each(cases)('rejects future $source $field before all side effects and preserves the review exactly', async ({ source, field }) => {
    const row = stage(source, { ...summary(source), [field]: '2099-01-01' });
    const before = sessionStorage.getItem('review-session-v1');
    const rules = useMerchantRuleStore.getState().rules;
    const writes = dependencies();
    await expect(finalizeReviewImport([row], writes)).rejects.toThrow('cannot be after today');
    expect(writes.addTransactions).not.toHaveBeenCalled();
    expect(writes.addBankSummary).not.toHaveBeenCalled();
    expect(writes.addCreditCardStatement).not.toHaveBeenCalled();

    expect(useTransactionStore.getState().transactions).toEqual([]);
    expect(useTransactionStore.getState().bankSummaries).toEqual([]);
    expect(useCreditCardStore.getState().statements).toEqual([]);
    expect(useMerchantRuleStore.getState().rules).toBe(rules);
    expect(sessionStorage.getItem('review-session-v1')).toBe(before);
    expect(reviewSessionRepository.load()?.statementSummary).toMatchObject({ [field]: '2099-01-01' });
  });

  it.each([SourceType.Bank, SourceType.CreditCard])('allows today and missing dates for %s without changing saved amounts', async source => {
    const supplied = { ...summary(source), statementDate: '2026-10-22', statementPeriodStart: null, statementPeriodEnd: null };
    const row = stage(source, supplied);
    const writes = dependencies();
    expect((await finalizeReviewImport([row], writes)).importedCount).toBe(1);
    expect(writes.addTransactions).toHaveBeenCalledTimes(1);

    expect(reviewSessionRepository.load()).toBeNull();
    if (source === SourceType.Bank) expect(useTransactionStore.getState().bankSummaries[0]).toMatchObject({ statementDate: '2026-10-22', closingBalance: 90 });
    else expect(useCreditCardStore.getState().statements[0]).toMatchObject({ totalDue: 100, paymentDueDate: new Date(2026, 10, 5) });
  });

  it('rejects the prior review counterexample at the actual save boundary', async () => {
    const row = stage(SourceType.Bank, { ...summary(SourceType.Bank), statementDate: '2099-01-01', statementPeriodEnd: '2098-12-31' });
    const writes = dependencies();
    await expect(finalizeReviewImport([row], writes)).rejects.toThrow('Statement date');
    expect(writes.addTransactions).not.toHaveBeenCalled();
    expect(writes.addBankSummary).not.toHaveBeenCalled();
  });

  it('rejects tomorrow immediately before midnight and accepts it on the next confirmation day', async () => {
    vi.setSystemTime(new Date(2026, 9, 22, 23, 59, 59, 999));
    const row = stage(SourceType.Bank, { ...summary(SourceType.Bank), statementDate: '2026-10-23' });
    const writes = dependencies();
    await expect(finalizeReviewImport([row], writes)).rejects.toThrow('after today (22 Oct 2026)');
    expect(writes.addTransactions).not.toHaveBeenCalled();
    vi.setSystemTime(new Date(2026, 9, 23));
    expect((await finalizeReviewImport([row], writes)).importedCount).toBe(1);
  });

  it('uses confirmation day rather than an older review parse date', async () => {
    const row = stage(SourceType.CreditCard, summary(SourceType.CreditCard));
    vi.setSystemTime(new Date(2026, 9, 23));
    expect((await finalizeReviewImport([row], dependencies())).importedCount).toBe(1);
    expect(useCreditCardStore.getState().statements).toHaveLength(1);
  });
});
