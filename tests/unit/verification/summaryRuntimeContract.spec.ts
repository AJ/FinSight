import { beforeEach, describe, expect, it } from 'vitest';
import { validateBankSummary, validateCCSummary } from '@/lib/verification/validationEngine';
import { finalizeReviewImport } from '@/lib/pipelines/postReviewPipeline';
import { reviewSessionRepository } from '@/lib/review/reviewSessionRepository';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { useMerchantRuleStore } from '@/lib/store/merchantRuleStore';
import { makeTransaction } from '../factories';
import { CategorizedBy, SourceType } from '@/types';
import '@/lib/categorization/categories';

const invalidText: unknown[] = [1234, true, [], {}, { name: 'Example' }];
const bankFields = ['accountNumber', 'accountHolderName', 'bankName', 'accountType'];
const cardFields = ['cardIssuer', 'cardLastFour', 'cardHolder'];

describe('summary runtime contract', () => {
  for (const [fields, validate] of [[bankFields, validateBankSummary], [cardFields, validateCCSummary]] as const) {
    for (const field of fields) {
      it.each(invalidText)(`rejects ${field} with an invalid runtime type: %j`, value => {
        const result = validate({ [field]: value });
        expect(result.valid).toBe(false);
        expect(result.errors.join(';')).toContain(`summary.${field}`);
        expect(result.data).toBeNull();
      });
      const permitted = field === 'cardLastFour'
        ? [null, undefined, '0000', '0001', '1234', '9999']
        : [null, undefined, '', '001234', 'XXXX1234'];
      it.each(permitted)(`preserves permitted ${field}: %j`, value => {
        const result = validate({ [field]: value });
        expect(result.valid).toBe(true);
        expect(result.data).toHaveProperty(field, value ?? null);
      });
    }
  }

  it.each(['', 'C', 'B-C', 'B-1234', '123', '12345', '001234', 'XXXX1234', '****1234',
    '12-3', ' 1234', '1234 ', '1234\n', '１２３４', '1234567890123456'])(
    'rejects an invalid card suffix without truncating or repairing it: %j', cardLastFour => {
      const result = validateCCSummary({ cardIssuer: 'Example', cardLastFour });
      expect(result.valid).toBe(false);
      expect(result.data).toBeNull();
      expect(result.errors).toContain('summary.cardLastFour must be exactly four digits as text or null');
    });

  it.each([1, 'points', [], true])('rejects a nonobject rewards value: %j', rewardPoints => {
    const result = validateCCSummary({ rewardPoints });
    expect(result.valid).toBe(false);
    expect(result.data).toBeNull();
    expect(result.errors.join(';')).toContain('summary.rewardPoints');
  });
  for (const field of ['opening', 'earned', 'redeemed', 'closing']) {
    it.each(['10', {}, [], true, NaN, Infinity])(`checks rewardPoints.${field}: %j`, value => {
      const result = validateCCSummary({ rewardPoints: { [field]: value } });
      expect(result.valid).toBe(false);
      expect(result.data).toBeNull();
      expect(result.errors.join(';')).toContain(`summary.rewardPoints.${field}`);
    });
  }
  it.each([null, {}, 'candidates', [null], [{ label: 1, value: 2 }], [{ label: 'Previous', value: '2' }]])(
    'checks every previous-balance candidate: %j', previousBalanceCandidates => {
      const result = validateCCSummary({ previousBalanceCandidates });
      expect(result.valid).toBe(false);
      expect(result.data).toBeNull();
      expect(result.errors.join(';')).toContain('summary.previousBalanceCandidates');
    });
  it('constructs checked data without copying arbitrary fields or changing known zero/negative values', () => {
    const bank = validateBankSummary({ accountNumber: '00001234', openingBalance: -12.34, closingBalance: 0, extra: { unsafe: true } });
    expect(bank.valid).toBe(true);
    expect(bank.data).toMatchObject({ accountNumber: '00001234', openingBalance: -12.34, closingBalance: 0 });
    expect(bank.data).not.toHaveProperty('extra');
    const card = validateCCSummary({ totalDue: 0, minimumDue: 0, rewardPoints: { opening: 0, earned: null },
      previousBalanceCandidates: [{ label: 'Previous balance', value: 0 }] });
    expect(card.valid).toBe(true);
    expect(card.data).toMatchObject({ totalDue: 0, rewardPoints: { opening: 0, earned: null, redeemed: null, closing: null } });
  });
  it('collects multiple invalid fields and does not compare unvalidated values', () => {
    const result = validateCCSummary({ cardIssuer: {}, totalDue: '100', minimumDue: 20, rewardPoints: { earned: '10' } });
    expect(result.data).toBeNull();
    for (const field of ['cardIssuer', 'totalDue', 'rewardPoints.earned']) expect(result.errors.join(';')).toContain(field);
    expect(result.errors).not.toContain('summary.totalDue must be >= minimumDue');
  });
});

describe('restored summary is validated before any import writes', () => {
  beforeEach(() => {
    localStorage.clear(); sessionStorage.clear();
    useTransactionStore.setState({ transactions: [], bankSummaries: [] });
    useCreditCardStore.setState({ statements: [] });
    useMerchantRuleStore.setState({ rules: [] });
  });
  it.each([
    { type: SourceType.Bank, summary: { accountNumber: 1234, closingBalance: 100 } },
    { type: SourceType.CreditCard, summary: { cardIssuer: 'A', cardLastFour: 'B-1234', totalDue: 900 } },
    { type: SourceType.CreditCard, summary: { cardIssuer: { name: 'Example' }, cardLastFour: '0001', totalDue: 100 } },
    { type: SourceType.CreditCard, summary: { cardIssuer: 'Example', cardLastFour: '0001', rewardPoints: { earned: '10' } } },
  ])('rejects $type invalid restored summary while preserving review and stores', async ({ type, summary }) => {
    const row = makeTransaction({ sourceType: type, transactionSubType: 'purchase', categorizedBy: CategorizedBy.Manual });
    // JSON is the genuine restoration boundary. No typed object is forged with a cast.
    sessionStorage.setItem('review-session-v1', JSON.stringify({ transactions: [row.toJSON()],
      currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, format: 'pdf', statementType: type,
      fileName: 'restored.pdf', parseDate: new Date().toISOString(), statementSummary: summary, warnings: [] }));
    const before = ['transaction-storage', 'credit-card-storage', 'merchant-rule-storage'].map(key => localStorage.getItem(key));
    const staged = sessionStorage.getItem('review-session-v1');
    let writes = 0;
    const real = useTransactionStore.getState();
    await expect(finalizeReviewImport(reviewSessionRepository.load()!.transactions, {
      addTransactions: (...args) => { writes++; return real.addTransactions(...args); },
      addBankSummary: value => { writes++; real.addBankSummary(value); },
      addCreditCardStatement: value => { writes++; useCreditCardStore.getState().addStatement(value); },
    })).rejects.toThrow(/summary\./);
    expect(writes).toBe(0);
    expect(['transaction-storage', 'credit-card-storage', 'merchant-rule-storage'].map(key => localStorage.getItem(key))).toEqual(before);
    expect(sessionStorage.getItem('review-session-v1')).toBe(staged);
  });
});
