import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { finalizeReviewImport } from '@/lib/pipelines/postReviewPipeline';
import { reviewSessionRepository } from '@/lib/review/reviewSessionRepository';
import { CategorizedBy, SourceType, TransactionType, type Transaction } from '@/types';
import { useMerchantRuleStore } from '@/lib/store/merchantRuleStore';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { findMerchantRuleForTransaction } from '@/lib/services/merchantRuleService';
import { REVIEW_REASONS, type ReviewReason } from '@/lib/review/reviewReasons';
import type { Summary, CCSummary } from '@/lib/parsers/extractSummary';
import '@/lib/categorization/categories';
import { makeTransaction, makeCategory } from '@tests/unit/factories';

beforeEach(() => { useTransactionStore.setState({ transactions: [], bankSummaries: [] }); useCreditCardStore.setState({ statements: [] }); useMerchantRuleStore.setState({ rules: [] }); });

const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };

describe('07E amounts through real finalization and persistence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
    useTransactionStore.setState({ transactions: [], bankSummaries: [] });
    useCreditCardStore.setState({ statements: [] });
    useMerchantRuleStore.setState({ rules: [] });
  });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  const amountFields = ['totalDue', 'minimumDue', 'creditLimit', 'availableCredit', 'previousBalance',
    'paymentsReceived', 'purchasesAndCharges', 'interestCharged', 'lateFee', 'otherCharges', 'cashbackEarned'] as const;
  it.each(amountFields.flatMap(field => [null, 0, 123.45].map(value => ({ field, value }))))(
    'preserves card $field=$value through import and reload', async ({ field, value }) => {
      const row = makeTransaction({ sourceType: SourceType.CreditCard, transactionSubType: 'purchase', categorizedBy: CategorizedBy.Manual });
      const summary: CCSummary = { statementDate: null, statementPeriodStart: null, statementPeriodEnd: null,
        cardIssuer: 'Example', cardLastFour: '1234', cardHolder: null, paymentDueDate: null,
        totalDue: 100, minimumDue: 10, creditLimit: 1000, availableCredit: 900, previousBalance: 0,
        paymentsReceived: 0, purchasesAndCharges: 100, interestCharged: 0, lateFee: 0, otherCharges: 0,
        cashbackEarned: 0, rewardPoints: { opening: null, earned: 0, redeemed: 2, closing: 3 }, [field]: value };
      // Vary one preserved field without creating an impossible statement in its
      // other fields. Finalization now enforces the existing summary rules too.
      if (field === 'totalDue' && value !== null) summary.minimumDue = Math.min(10, value);
      if (field === 'minimumDue' && value !== null) summary.totalDue = Math.max(100, value);
      if (field === 'creditLimit' && value !== null) summary.availableCredit = Math.min(900, value);
      reviewSessionRepository.save({ transactions: [row], currency: INR, format: 'pdf', statementType: SourceType.CreditCard,
        fileName: 'amounts.pdf', parseDate: new Date(), statementSummary: summary, warnings: [] });
      await finalizeReviewImport([row], { addTransactions: useTransactionStore.getState().addTransactions,
        addCreditCardStatement: useCreditCardStore.getState().addStatement });
      await useCreditCardStore.persist.rehydrate();
      await useTransactionStore.persist.rehydrate();
      const saved = useCreditCardStore.getState().statements[0];
      expect(saved[field]).toBe(value);
      expect(saved.rewardPoints).toMatchObject({ openingBalance: null, earned: 0, redeemed: 2, expired: null, closingBalance: 3 });
      expect(useTransactionStore.getState().transactions[0]).toMatchObject({ amount: row.amount,
        description: row.description, type: row.type, transactionSubType: row.transactionSubType, category: { id: row.category.id } });
    });

  it.each([null, 0, 123.45])('retains a bank summary with closing balance %s and an unknown opening balance', async closingBalance => {
    const row = makeTransaction({ sourceType: SourceType.Bank, transactionSubType: 'purchase', categorizedBy: CategorizedBy.Manual });
    const summary: Summary = { statementDate: null, statementPeriodStart: null, statementPeriodEnd: null,
      accountNumber: null, accountHolderName: null, bankName: null, accountType: null, openingBalance: null, closingBalance };
    reviewSessionRepository.save({ transactions: [row], currency: INR, format: 'pdf', statementType: SourceType.Bank,
      fileName: 'bank-amounts.pdf', parseDate: new Date(), statementSummary: summary, warnings: [] });
    await finalizeReviewImport([row], { addTransactions: useTransactionStore.getState().addTransactions,
      addBankSummary: useTransactionStore.getState().addBankSummary });
    await useTransactionStore.persist.rehydrate();
    expect(useTransactionStore.getState().bankSummaries).toHaveLength(1);
    expect(useTransactionStore.getState().bankSummaries[0]).toMatchObject({ openingBalance: null, closingBalance });
    expect(useTransactionStore.getState().transactions).toHaveLength(1);
  });
});

describe('07D statement dates through real finalization and persistence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
    useTransactionStore.setState({ transactions: [], bankSummaries: [] });
    useCreditCardStore.setState({ statements: [] });
    useMerchantRuleStore.setState({ rules: [] });
  });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  it('captures latest reviewed evidence before overlap deduplication and retains the explicit closing date', async () => {
    const latest = makeTransaction({ id: 'existing', sourceType: SourceType.Bank, date: new Date('2025-11-30'),
      transactionSubType: 'purchase', categorizedBy: CategorizedBy.Manual });
    const older = makeTransaction({ id: 'older', sourceType: SourceType.Bank, date: new Date('2025-11-02'),
      transactionSubType: 'purchase', categorizedBy: CategorizedBy.Manual });
    useTransactionStore.getState().addTransactions([latest]);
    const summary: Summary = { statementDate: '2025-12-05', statementPeriodStart: null, statementPeriodEnd: null,
      closingBalanceDate: '2025-11-30', accountNumber: null, accountHolderName: null, bankName: null, accountType: null,
      openingBalance: 500, closingBalance: 400 };
    reviewSessionRepository.save({ transactions: [latest, older], currency: INR, format: 'pdf', statementType: SourceType.Bank,
      fileName: 'overlap.pdf', parseDate: new Date(), statementSummary: summary, warnings: [] });
    await finalizeReviewImport([latest, older], { addTransactions: useTransactionStore.getState().addTransactions,
      addBankSummary: useTransactionStore.getState().addBankSummary });
    await useTransactionStore.persist.rehydrate();
    expect(useTransactionStore.getState().transactions).toHaveLength(2);
    expect(useTransactionStore.getState().bankSummaries[0]).toMatchObject({ statementDate: '2025-12-05',
      closingBalanceDate: '2025-11-30', statementPeriodEnd: null, lastTransactionDate: '2025-11-30T00:00:00.000Z' });
  });

  it('rejects an impossible summary date before writing transactions or learning rules', async () => {
    const row = makeTransaction({ sourceType: SourceType.Bank, transactionSubType: 'purchase', categorizedBy: CategorizedBy.Manual });
    const summary: Summary = { statementDate: '2025-02-30', statementPeriodStart: null, statementPeriodEnd: null,
      accountNumber: null, accountHolderName: null, bankName: null, accountType: null, openingBalance: 0, closingBalance: 100 };
    reviewSessionRepository.save({ transactions: [row], currency: INR, format: 'pdf', statementType: SourceType.Bank,
      fileName: 'invalid-date.pdf', parseDate: new Date(), statementSummary: summary, warnings: [] });
    await expect(finalizeReviewImport([row], { addTransactions: useTransactionStore.getState().addTransactions,
      addBankSummary: useTransactionStore.getState().addBankSummary })).rejects.toThrow();
    expect(useTransactionStore.getState().transactions).toHaveLength(0);
    expect(useTransactionStore.getState().bankSummaries).toHaveLength(0);
    expect(useMerchantRuleStore.getState().rules).toHaveLength(0);
    expect(reviewSessionRepository.load()).not.toBeNull();
  });

  it.each([SourceType.Bank, SourceType.CreditCard].flatMap(sourceType => [
    { sourceType, start: null, end: '2025-11-30' },
    { sourceType, start: '2025-11-01', end: null },
    { sourceType, start: null, end: null },
  ]))('keeps missing $sourceType dates missing with start=$start and end=$end', async ({ sourceType, start, end }) => {
    const row = makeTransaction({ id: 'date-row', sourceType, date: new Date('2025-11-27'),
      transactionSubType: 'purchase', categorizedBy: CategorizedBy.Manual });
    const dates = { statementDate: null, statementPeriodStart: start, statementPeriodEnd: end };
    const summary: Summary = sourceType === SourceType.Bank
      ? { ...dates, accountNumber: null, accountHolderName: null, bankName: null, accountType: null, openingBalance: 500, closingBalance: 400 }
      : { ...dates, cardIssuer: 'Example Bank', cardLastFour: '1234', cardHolder: null, paymentDueDate: null,
          totalDue: 100, minimumDue: 10, creditLimit: 1000, availableCredit: 900, previousBalance: 0,
          paymentsReceived: 0, purchasesAndCharges: 100, interestCharged: null, lateFee: null, otherCharges: null,
          cashbackEarned: null, rewardPoints: null };
    reviewSessionRepository.save({ transactions: [row], currency: INR, format: 'pdf', statementType: sourceType,
      fileName: 'dated-period.pdf', parseDate: new Date(), statementSummary: summary, warnings: [] });
    await finalizeReviewImport([row], {
      addTransactions: useTransactionStore.getState().addTransactions,
      addBankSummary: useTransactionStore.getState().addBankSummary,
      addCreditCardStatement: useCreditCardStore.getState().addStatement,
    });
    await useTransactionStore.persist.rehydrate();
    await useCreditCardStore.persist.rehydrate();
    if (sourceType === SourceType.Bank) {
      expect(useTransactionStore.getState().bankSummaries[0]).toMatchObject({
        statementDate: null, statementPeriodStart: start, statementPeriodEnd: end,
        lastTransactionDate: '2025-11-27T00:00:00.000Z', closingBalance: 400,
      });
    } else {
      expect(useCreditCardStore.getState().statements[0]).toMatchObject({
        statementDate: null, paymentDueDate: null,
        statementPeriod: { start: start ? new Date(2025, 10, 1) : null, end: end ? new Date(2025, 10, 30) : null },
        lastTransactionDate: new Date('2025-11-27'), totalDue: 100,
      });
    }
    expect(useTransactionStore.getState().transactions[0]).toMatchObject({ description: row.description,
      date: row.date, amount: row.amount, type: row.type, transactionSubType: row.transactionSubType });
  });
});

describe('finalizeReviewImport', () => {
  const defaultDependencies = {
    addTransactions: vi.fn(useTransactionStore.getState().addTransactions),
    addCreditCardStatement: vi.fn(useCreditCardStore.getState().addStatement),
  };

  beforeEach(() => {
    sessionStorage.clear();
    vi.clearAllMocks();
    useMerchantRuleStore.setState({ rules: [] });
  });

  it('throws when no review session exists', async () => {
    await expect(
      finalizeReviewImport([], defaultDependencies),
    ).rejects.toThrow('No staged review session found');
  });

  it.each(['', ' \t\n', '\u00a0'])('rejects blank narration %j before any batch side effect and retains the review draft', async description => {
    const original = makeTransaction({ id: 'valid-before-blank', description: 'Original purchase',
      transactionSubType: 'purchase', categorizedBy: CategorizedBy.AI });
    const corrected = original.cloneWith({ description: 'Reviewed purchase', category: 'dining', categorizedBy: CategorizedBy.Manual });
    const blank = makeTransaction({ id: 'blank', transactionSubType: 'purchase' }).cloneWith({ description });
    reviewSessionRepository.save({ transactions: [original, blank], currency: INR, format: 'csv', statementType: 'bank',
      fileName: 'required-descriptions.csv', parseDate: new Date(), warnings: [] });
    const reviewBefore = sessionStorage.getItem('review-session-v1');
    const rulesBefore = useMerchantRuleStore.getState().rules;
    const transactionsBefore = useTransactionStore.getState().transactions;
    const bankBefore = useTransactionStore.getState().bankSummaries;
    const cardsBefore = useCreditCardStore.getState().statements;
    await expect(finalizeReviewImport([corrected, blank], {
      addTransactions: useTransactionStore.getState().addTransactions,
      addBankSummary: useTransactionStore.getState().addBankSummary,
      addCreditCardStatement: useCreditCardStore.getState().addStatement,
    })).rejects.toThrow('Enter a transaction description.');
    expect(useTransactionStore.getState().transactions).toBe(transactionsBefore);
    expect(useTransactionStore.getState().bankSummaries).toBe(bankBefore);
    expect(useCreditCardStore.getState().statements).toBe(cardsBefore);
    expect(useMerchantRuleStore.getState().rules).toBe(rulesBefore);
    expect(sessionStorage.getItem('review-session-v1')).toBe(reviewBefore);
    expect(original.description).toBe('Original purchase');
  });

  it.each([
    [SourceType.CreditCard, 'debit', 'debt', 'cc_bill_payment'],
    [SourceType.Bank, 'credit', 'debt', 'cc_bill_payment'],
    [SourceType.CreditCard, 'credit', 'income', 'income'],
  ] as const)('rejects confirmed %s/%s/%s/%s before any import side effects', async (sourceType, type, transactionSubType, category) => {
    const original = makeTransaction({ id: 'valid', transactionSubType: 'purchase', categorizedBy: CategorizedBy.AI });
    const changed = original.cloneWith({ category: 'dining', categorizedBy: CategorizedBy.Manual });
    const invalid = makeTransaction({ id: 'invalid', sourceType, type, transactionSubType,
      category: makeCategory(category), confidence: 0.99, categorizedBy: CategorizedBy.AI });
    reviewSessionRepository.save({ transactions: [original, invalid], currency: INR, format: 'csv', statementType: 'bank',
      fileName: 'test.csv', parseDate: new Date(), warnings: [], sourceMetadata: { sourceFileHash: 'hash' } });
    const savedBefore = sessionStorage.getItem('review-session-v1');
    const rulesBefore = useMerchantRuleStore.getState().rules;
    const dependencies = { addTransactions: vi.fn(useTransactionStore.getState().addTransactions), addCreditCardStatement: vi.fn(useCreditCardStore.getState().addStatement), addBankSummary: vi.fn(useTransactionStore.getState().addBankSummary) };
    await expect(finalizeReviewImport([changed, invalid], dependencies)).rejects.toThrow('Transaction classification is not valid');
    expect(dependencies.addTransactions).not.toHaveBeenCalled();
    expect(dependencies.addCreditCardStatement).not.toHaveBeenCalled();
    expect(dependencies.addBankSummary).not.toHaveBeenCalled();
    expect(useMerchantRuleStore.getState().rules).toBe(rulesBefore);
    expect(sessionStorage.getItem('review-session-v1')).toBe(savedBefore);
  });

  it('imports both ordinary bill-payment sides using row source, not statement context', async () => {
    const rows = [
      makeTransaction({ id: 'bank-payment', sourceType: SourceType.Bank, type: 'debit', transactionSubType: 'debt', category: makeCategory('cc_bill_payment') }),
      makeTransaction({ id: 'card-payment', sourceType: SourceType.CreditCard, type: 'credit', transactionSubType: 'debt', category: makeCategory('cc_bill_payment') }),
    ];
    reviewSessionRepository.save({ transactions: rows, currency: INR, format: 'csv', statementType: 'credit_card',
      fileName: 'test.csv', parseDate: new Date(), warnings: [] });
    expect((await finalizeReviewImport(rows, defaultDependencies)).importedCount).toBe(2);
    expect(defaultDependencies.addTransactions).toHaveBeenCalledWith(rows, { skipDedup: false });
    expect(reviewSessionRepository.load()).toBeNull();
  });

  it.each([SourceType.Bank, SourceType.CreditCard])('imports explicit bill-payment reversals as Adjustment without changing %s data', async sourceType => {
    const row = makeTransaction({ sourceType, type: sourceType === SourceType.Bank ? 'credit' : 'debit',
      transactionSubType: 'adjustment', category: makeCategory('adjustment') });
    reviewSessionRepository.save({ transactions: [row], currency: INR, format: 'csv', statementType: sourceType,
      fileName: 'test.csv', parseDate: new Date(), warnings: [] });
    await finalizeReviewImport([row], defaultDependencies);
    expect(defaultDependencies.addTransactions).toHaveBeenCalledWith([row], { skipDedup: false });
  });

  it('adds reviewed transactions to the store', async () => {
    const original = makeTransaction({ id: 'txn-1', description: 'Coffee Shop', amount: 250, transactionSubType: 'purchase' });

    reviewSessionRepository.save({
      transactions: [original],
      currency: INR,
      format: 'csv',
      statementType: 'bank',
      fileName: 'test.csv',
      parseDate: new Date(),
      statementSummary: null,
      warnings: [],
    });

    const reviewed = makeTransaction({ id: 'txn-1', description: 'Coffee Shop', amount: 250, transactionSubType: 'purchase' });
    const result = await finalizeReviewImport([reviewed], defaultDependencies);

    expect(defaultDependencies.addTransactions).toHaveBeenCalledWith([reviewed], { skipDedup: false });
    expect(result.importedCount).toBe(1);
  });

  it.each([undefined, null, 'unknown'])('rejects an invalid reviewed source %s before learning or committing and retains the review session', async (source) => {
    const original = makeTransaction({ id: 'valid', description: 'Coffee Shop', transactionSubType: 'purchase', category: makeCategory('shopping'), categorizedBy: CategorizedBy.AI });
    const changed = original.cloneWith({ category: 'dining', categorizedBy: CategorizedBy.Manual });
    const invalid = makeTransaction({ id: 'invalid', description: 'Invalid source' }).cloneWith({ sourceType: source as SourceType });
    reviewSessionRepository.save({
      transactions: [original, invalid], currency: INR, format: 'csv', statementType: 'bank',
      fileName: 'test.csv', parseDate: new Date(), warnings: [],
      sourceMetadata: { sourceFileHash: 'test-hash', isDuplicateImport: true },
    });
    const savedBefore = sessionStorage.getItem('review-session-v1');
    const rulesBefore = useMerchantRuleStore.getState().rules;
    const dependencies = { addTransactions: vi.fn(useTransactionStore.getState().addTransactions), addCreditCardStatement: vi.fn(useCreditCardStore.getState().addStatement), addBankSummary: vi.fn(useTransactionStore.getState().addBankSummary) };

    await expect(finalizeReviewImport([changed, invalid], dependencies)).rejects.toThrow('Transaction source must be "bank" or "credit_card"');
    expect(dependencies.addTransactions).not.toHaveBeenCalled();
    expect(dependencies.addCreditCardStatement).not.toHaveBeenCalled();
    expect(dependencies.addBankSummary).not.toHaveBeenCalled();
    expect(useMerchantRuleStore.getState().rules).toBe(rulesBefore);
    expect(sessionStorage.getItem('review-session-v1')).toBe(savedBefore);
  });

  it.each([SourceType.Bank, SourceType.CreditCard])('retains %s source through review reload, edit and hash stamping', async (sourceType) => {
    const original = makeTransaction({ id: 'source-roundtrip', sourceType, transactionSubType: 'purchase' });
    reviewSessionRepository.save({
      transactions: [original], currency: INR, format: 'pdf', statementType: sourceType,
      fileName: 'test.pdf', parseDate: new Date(), warnings: [], sourceMetadata: { sourceFileHash: 'test-hash' },
    });
    const reviewed = reviewSessionRepository.load()!.transactions[0].cloneWith({ description: 'Reviewed description' });
    const addTransactions = vi.fn(useTransactionStore.getState().addTransactions);
    await finalizeReviewImport([reviewed], { addTransactions });
    expect(addTransactions.mock.calls[0][0][0].toJSON()).toEqual({ ...reviewed.toJSON(), sourceFileHash: 'test-hash' });
    expect(addTransactions.mock.calls[0][0][0].sourceType).toBe(sourceType);
  });

  it('learns merchant rules when user manually changes category', async () => {
    const original = makeTransaction({
      id: 'txn-1', description: 'Coffee Shop', amount: 250, transactionSubType: 'purchase',
      category: makeCategory('shopping'), categorizedBy: CategorizedBy.AI,
    });
    const reviewed = makeTransaction({
      id: 'txn-1', description: 'Coffee Shop', amount: 250, transactionSubType: 'purchase',
      category: makeCategory('dining'), categorizedBy: CategorizedBy.Manual,
    });

    reviewSessionRepository.save({
      transactions: [original],
      currency: INR,
      format: 'csv',
      statementType: 'bank',
      fileName: 'test.csv',
      parseDate: new Date(),
      statementSummary: null,
      warnings: [],
    });

    const result = await finalizeReviewImport([reviewed], defaultDependencies);
    expect(result.learnedRuleUpdates).toBe(1);
    expect(findMerchantRuleForTransaction(reviewed)?.categoryVotes).toEqual({ dining: 1 });
  });

  it('does not learn rules when category unchanged', async () => {
    const original = makeTransaction({
      id: 'txn-1', description: 'Coffee Shop', amount: 250, transactionSubType: 'purchase',
      category: makeCategory('shopping'), categorizedBy: CategorizedBy.AI,
    });
    const reviewed = makeTransaction({
      id: 'txn-1', description: 'Coffee Shop', amount: 250, transactionSubType: 'purchase',
      category: makeCategory('shopping'), categorizedBy: CategorizedBy.Manual,
    });

    reviewSessionRepository.save({
      transactions: [original],
      currency: INR,
      format: 'csv',
      statementType: 'bank',
      fileName: 'test.csv',
      parseDate: new Date(),
      statementSummary: null,
      warnings: [],
    });

    const result = await finalizeReviewImport([reviewed], defaultDependencies);
    expect(result.learnedRuleUpdates).toBe(0);
  });

  it('creates CC statement for credit card statements', async () => {
    const reviewed = makeTransaction({ sourceType: SourceType.CreditCard, id: 'txn-1', description: 'Amazon', amount: 1299, transactionSubType: 'purchase' });

    reviewSessionRepository.save({
      transactions: [reviewed],
      currency: INR,
      format: 'pdf',
      statementType: 'credit_card',
      fileName: 'cc-statement.pdf',
      parseDate: new Date(),
      statementSummary: {
        statementDate: '2025-10-31',
        paymentDueDate: '2025-11-15',
        totalDue: 1299,
        minimumDue: 130,
        previousBalance: 0,
        creditLimit: 100000,
        availableCredit: 98701,
        cardLastFour: '1234',
        cardIssuer: 'Test Bank',
        cardHolder: null,
        statementPeriodStart: null,
        statementPeriodEnd: null,
        purchasesAndCharges: 1299,
        paymentsReceived: 0,
        interestCharged: null,
        lateFee: null,
        otherCharges: null,
        cashbackEarned: null,
        rewardPoints: null,
      },
      warnings: [],
    });

    await finalizeReviewImport([reviewed], defaultDependencies);

    expect(defaultDependencies.addCreditCardStatement).toHaveBeenCalledWith(
      expect.objectContaining({
        fileName: 'cc-statement.pdf',
        totalDue: 1299,
        minimumDue: 130,
        cardLastFour: '1234',
      }),
    );
  });

  it('does not create CC statement for bank statements', async () => {
    const reviewed = makeTransaction({ id: 'txn-1', description: 'Salary', amount: 50000, type: 'credit', transactionSubType: 'income', category: makeCategory('income') });

    reviewSessionRepository.save({
      transactions: [reviewed],
      currency: INR,
      format: 'csv',
      statementType: 'bank',
      fileName: 'bank.csv',
      parseDate: new Date(),
      statementSummary: {
        statementDate: null,
        statementPeriodStart: null,
        statementPeriodEnd: null,
        accountNumber: null,
        accountHolderName: null,
        bankName: null,
        accountType: null,
        openingBalance: 10000,
        closingBalance: 60000,
      },
      warnings: [],
    });

    await finalizeReviewImport([reviewed], defaultDependencies);
    expect(defaultDependencies.addCreditCardStatement).not.toHaveBeenCalled();
  });

  it('clears review session after import', async () => {
    const reviewed = makeTransaction({ id: 'txn-1', description: 'Coffee Shop', amount: 250, transactionSubType: 'purchase' });

    reviewSessionRepository.save({
      transactions: [reviewed],
      currency: INR,
      format: 'csv',
      statementType: 'bank',
      fileName: 'test.csv',
      parseDate: new Date(),
      statementSummary: null,
      warnings: [],
    });

    await finalizeReviewImport([reviewed], defaultDependencies);
    expect(reviewSessionRepository.load()).toBeNull();
  });

  it('returns result with correct structure', async () => {
    const reviewed = makeTransaction({ id: 'txn-1', description: 'Coffee Shop', amount: 250, transactionSubType: 'purchase' });

    reviewSessionRepository.save({
      transactions: [reviewed],
      currency: INR,
      format: 'csv',
      statementType: 'bank',
      fileName: 'test.csv',
      parseDate: new Date(),
      statementSummary: null,
      warnings: [],
    });

    const result = await finalizeReviewImport([reviewed], defaultDependencies);

    expect(result).toHaveProperty('importedCount', 1);
    expect(result).toHaveProperty('learnedRuleUpdates');
    expect(result).toHaveProperty('postImportJobsTriggered');
    expect(result).toHaveProperty('warnings');
    expect(result.skippedCount).toBe(0);
  });

  it('stamps transactions with sourceFileHash when present', async () => {
    const reviewed = makeTransaction({ id: 'txn-1', description: 'Coffee', amount: 100, transactionSubType: 'purchase' });

    reviewSessionRepository.save({
      transactions: [reviewed],
      currency: INR,
      format: 'csv',
      statementType: 'bank',
      fileName: 'test.csv',
      parseDate: new Date(),
      statementSummary: null,
      sourceMetadata: { sourceFileHash: 'sha256abc' },
      warnings: [],
    });

    await finalizeReviewImport([reviewed], defaultDependencies);

    expect(defaultDependencies.addTransactions).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ sourceFileHash: 'sha256abc' }),
      ]),
      { skipDedup: false },
    );
  });

  it('maps credit card statement with full fields including rewardPoints', async () => {
    const reviewed = makeTransaction({ sourceType: SourceType.CreditCard, id: 'txn-1', description: 'Amazon', amount: 5000, transactionSubType: 'purchase' });

    reviewSessionRepository.save({
      transactions: [reviewed],
      currency: INR,
      format: 'pdf',
      statementType: 'credit_card',
      fileName: 'cc-full.pdf',
      parseDate: new Date(),
      statementSummary: {
        statementDate: '2025-10-31',
        paymentDueDate: '2025-11-25',
        statementPeriodStart: '2025-10-01',
        statementPeriodEnd: '2025-10-31',
        totalDue: 5000,
        minimumDue: 500,
        previousBalance: 2000,
        creditLimit: 100000,
        availableCredit: 95000,
        cardLastFour: '5678',
        cardIssuer: 'HDFC',
        cardHolder: 'John Doe',
        purchasesAndCharges: 5000,
        paymentsReceived: 2000,
        interestCharged: 150,
        lateFee: 0,
        otherCharges: 50,
        cashbackEarned: 75,
        rewardPoints: {
          opening: 1000,
          earned: 200,
          redeemed: 50,
          closing: 1150,
        },
      },
      warnings: [],
    });

    await finalizeReviewImport([reviewed], defaultDependencies);

    expect(defaultDependencies.addCreditCardStatement).toHaveBeenCalledWith(
      expect.objectContaining({
        fileName: 'cc-full.pdf',
        cardLastFour: '5678',
        cardIssuer: 'HDFC',
        cardHolder: 'John Doe',
        totalDue: 5000,
        minimumDue: 500,
        interestCharged: 150,
        otherCharges: 50,
        cashbackEarned: 75,
        rewardPoints: {
          openingBalance: 1000,
          earned: 200,
          redeemed: 50,
          expired: null,
          closingBalance: 1150,
          expiringNext: undefined,
          expiringNextDate: undefined,
        },
        statementPeriod: {
          start: expect.any(Date),
          end: expect.any(Date),
        },
        statementDate: expect.any(Date),
        paymentDueDate: expect.any(Date),
      }),
    );
  });

  it.each([undefined, null])('restores a draft with warnings=%s as an empty list', async warnings => {
    const reviewed = makeTransaction({ id: 'txn-1', description: 'Coffee', amount: 100, transactionSubType: 'purchase' });
    reviewSessionRepository.save({
      transactions: [reviewed], currency: INR, format: 'csv', statementType: 'bank',
      fileName: 'test.csv', parseDate: new Date(), statementSummary: null, warnings: [],
    });
    // Older drafts can omit warnings or store null even though new drafts require an array.
    const stored = JSON.parse(sessionStorage.getItem('review-session-v1') ?? 'null');
    sessionStorage.setItem('review-session-v1', JSON.stringify({ ...stored, warnings }));
    const result = await finalizeReviewImport([reviewed], defaultDependencies);
    expect(result.warnings).toEqual([]);
  });

  it('passes skipDedup:true when isDuplicateImport is true', async () => {
    const reviewed = makeTransaction({ id: 'txn-1', description: 'Coffee', amount: 100, transactionSubType: 'purchase' });

    reviewSessionRepository.save({
      transactions: [reviewed],
      currency: INR,
      format: 'csv',
      statementType: 'bank',
      fileName: 'test.csv',
      parseDate: new Date(),
      statementSummary: null,
      sourceMetadata: { sourceFileHash: 'abc', isDuplicateImport: true },
      warnings: [],
    });

    await finalizeReviewImport([reviewed], defaultDependencies);

    expect(defaultDependencies.addTransactions).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ sourceFileHash: 'abc' })]),
      { skipDedup: true },
    );
  });

  it('passes skipDedup:false when isDuplicateImport is absent', async () => {
    const reviewed = makeTransaction({ id: 'txn-1', description: 'Coffee', amount: 100, transactionSubType: 'purchase' });

    reviewSessionRepository.save({
      transactions: [reviewed],
      currency: INR,
      format: 'csv',
      statementType: 'bank',
      fileName: 'test.csv',
      parseDate: new Date(),
      statementSummary: null,
      sourceMetadata: { sourceFileHash: 'abc' },
      warnings: [],
    });

    await finalizeReviewImport([reviewed], defaultDependencies);

    expect(defaultDependencies.addTransactions).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ sourceFileHash: 'abc' })]),
      { skipDedup: false },
    );
  });
});

describe('review correction learning through real stores', () => {
  const originalTransactionState = useTransactionStore.getState();
  const originalCardState = useCreditCardStore.getState();
  const originalRules = useMerchantRuleStore.getState().rules;
  const dependencies = {
    addTransactions: useTransactionStore.getState().addTransactions,
    addCreditCardStatement: useCreditCardStore.getState().addStatement,
    addBankSummary: useTransactionStore.getState().addBankSummary,
  };

  beforeEach(() => {
    sessionStorage.clear();
    useTransactionStore.setState({ transactions: [], bankSummaries: [] });
    useCreditCardStore.setState({ statements: [] });
    useMerchantRuleStore.setState({ rules: [] });
  });

  afterEach(() => {
    useTransactionStore.setState(originalTransactionState);
    useCreditCardStore.setState(originalCardState);
    useMerchantRuleStore.setState({ rules: originalRules });
  });

  function startReview(transactions: Transaction[]) {
    reviewSessionRepository.save({
      transactions, currency: INR, format: 'csv', statementType: transactions[0]?.sourceType ?? 'bank',
      fileName: 'review.csv', parseDate: new Date('2025-01-15'), warnings: [],
      sourceMetadata: { sourceFileHash: 'review-correction-hash' },
    });
    return reviewSessionRepository.load()!;
  }

  describe('07B finalization blocking reasons', () => {
    const blockingReasons: ReviewReason[] = [
      'classification_unresolved', 'missing_or_invalid_field', 'self_transfer_unresolved',
      'invalid_subtype_category', 'subtype_direction_mismatch', 'subtype_inferred',
    ];
    const summaries: Record<SourceType, Summary> = {
      bank: {
        statementDate: '2025-02-01', statementPeriodStart: '2025-01-01', statementPeriodEnd: '2025-01-31',
        accountNumber: null, accountHolderName: null, bankName: null, accountType: null,
        openingBalance: 500, closingBalance: 250,
      },
      credit_card: {
        cardLastFour: '1234', cardIssuer: 'Test Bank', cardHolder: null,
        statementPeriodStart: '2025-01-01', statementPeriodEnd: '2025-01-31',
        statementDate: '2025-02-01', paymentDueDate: '2025-02-20', totalDue: 250,
        minimumDue: 25, creditLimit: 10000, availableCredit: 9750,
        previousBalance: 0, paymentsReceived: 0, purchasesAndCharges: 250,
        interestCharged: 0, lateFee: 0, otherCharges: 0, cashbackEarned: 0, rewardPoints: null,
      },
    };

    it('covers every shared blocking reason without duplicating severity in production', () => {
      expect(blockingReasons.slice().sort()).toEqual(Object.entries(REVIEW_REASONS)
        .filter(([, reason]) => reason.severity === 'hard').map(([key]) => key).sort());
    });

    for (const sourceType of [SourceType.Bank, SourceType.CreditCard]) {
      it.each(blockingReasons)('blocks %s before any writes or rule learning for ' + sourceType, async (reason) => {
        const existing = makeTransaction({ id: 'existing', description: 'Previous purchase', sourceType,
          transactionSubType: 'purchase', categorizedBy: CategorizedBy.Manual });
        useTransactionStore.getState().addTransactions([existing]);
        const original = makeTransaction({ id: 'confirmed-first', description: 'Coffee Shop', sourceType,
          transactionSubType: 'purchase', category: makeCategory('shopping'), categorizedBy: CategorizedBy.AI });
        const unresolved = makeTransaction({ id: 'unresolved-last', description: 'Unconfirmed purchase', sourceType,
          transactionSubType: 'purchase', category: makeCategory('shopping'), confidence: 0.99,
          reviewReasons: [reason] }).cloneWith({ verificationConfidence: 1 });
        const session = startReview([original, unresolved]);
        session.statementSummary = summaries[sourceType];
        const corrected = original.cloneWith({ category: 'dining', categorizedBy: CategorizedBy.Manual });
        reviewSessionRepository.save({ ...session, transactions: [corrected, unresolved] });
        const transactionsBefore = useTransactionStore.getState().transactions;
        const bankBefore = useTransactionStore.getState().bankSummaries;
        const cardsBefore = useCreditCardStore.getState().statements;
        const rulesBefore = useMerchantRuleStore.getState().rules;
        const reviewBefore = sessionStorage.getItem('review-session-v1');
        const persistedBefore = ['transaction-storage', 'credit-card-storage', 'merchant-rule-storage']
          .map(key => localStorage.getItem(key));

        await expect(finalizeReviewImport(reviewSessionRepository.load()!.transactions, dependencies))
          .rejects.toThrow('Some transactions still require review');

        expect(useTransactionStore.getState().transactions).toBe(transactionsBefore);
        expect(useTransactionStore.getState().bankSummaries).toBe(bankBefore);
        expect(useCreditCardStore.getState().statements).toBe(cardsBefore);
        expect(useMerchantRuleStore.getState().rules).toBe(rulesBefore);
        expect(sessionStorage.getItem('review-session-v1')).toBe(reviewBefore);
        expect(['transaction-storage', 'credit-card-storage', 'merchant-rule-storage']
          .map(key => localStorage.getItem(key))).toEqual(persistedBefore);
      });

      it.each(['low_confidence', 'fingerprint_collision', 'source_line_missing'] as const)(
        'imports an advisory-only %s row for ' + sourceType, async (reason) => {
          const row = makeTransaction({ id: 'advisory', description: 'Coffee Shop', sourceType,
            transactionSubType: 'purchase', category: makeCategory('dining'),
            categorizedBy: CategorizedBy.Manual, reviewReasons: [reason] });
          startReview([row]);
          const result = await finalizeReviewImport(reviewSessionRepository.load()!.transactions, dependencies);
          expect(result.importedCount).toBe(1);
          expect(useTransactionStore.getState().transactions[0].reviewReasons)
            .toEqual(reason === 'fingerprint_collision' ? [] : [reason]);
          expect(reviewSessionRepository.load()).toBeNull();
        },
      );
    }

    it('imports an explicitly resolved classification after save and reload', async () => {
      const unresolved = makeTransaction({ id: 'resolved', description: 'Reviewed purchase', transactionSubType: 'purchase',
        category: makeCategory('shopping'), reviewReasons: ['classification_unresolved'] });
      const session = startReview([unresolved]);
      const resolved = unresolved.cloneWith({ transactionSubType: 'purchase', category: 'dining',
        categorizedBy: CategorizedBy.Manual, reviewReasons: [] });
      reviewSessionRepository.save({ ...session, transactions: [resolved] });
      const result = await finalizeReviewImport(reviewSessionRepository.load()!.transactions, dependencies);
      expect(result.importedCount).toBe(1);
      expect(result.learnedRuleUpdates).toBe(1);
      expect(useTransactionStore.getState().transactions[0].toJSON()).toMatchObject({
        ...resolved.toJSON(), sourceFileHash: 'review-correction-hash',
      });
    });
  });

  it.each([
    [SourceType.Bank, false], [SourceType.Bank, true],
    [SourceType.CreditCard, false], [SourceType.CreditCard, true],
  ] as const)('learns exactly once after %s autosave (refresh: %s)', async (sourceType, refresh) => {
    const original = makeTransaction({
      id: 'correction', description: 'Coffee Shop', merchant: 'Coffee Shop', amount: 250,
      sourceType, transactionSubType: 'purchase', category: makeCategory('shopping'),
      categorizedBy: CategorizedBy.AI, confidence: 0.92, sourceLine: 12,
    });
    const session = startReview([original]);
    const corrected = session.transactions[0].cloneWith({
      category: 'dining', categorizedBy: CategorizedBy.Manual, description: 'Corrected coffee narration',
    });
    reviewSessionRepository.save({ ...session, transactions: [corrected] });
    reviewSessionRepository.save({ ...reviewSessionRepository.load()!, transactions: [corrected] });
    expect(useMerchantRuleStore.getState().rules).toEqual([]);
    const reviewed = refresh ? reviewSessionRepository.load()!.transactions : [corrected];

    const result = await finalizeReviewImport(reviewed, dependencies);

    expect(result.learnedRuleUpdates).toBe(1);
    expect(findMerchantRuleForTransaction(corrected)).toMatchObject({
      activeCategoryId: 'dining', categoryVotes: { dining: 1 }, totalConfirmations: 1,
      direction: 'debit', sourceType, sampleDescription: 'Corrected coffee narration',
    });
    expect(useTransactionStore.getState().transactions).toHaveLength(1);
    expect(useTransactionStore.getState().transactions[0].toJSON()).toMatchObject({
      ...corrected.toJSON(), sourceFileHash: 'review-correction-hash',
    });
    expect(reviewSessionRepository.load()).toBeNull();
    await expect(finalizeReviewImport(reviewed, dependencies)).rejects.toThrow('No staged review session');
    expect(findMerchantRuleForTransaction(corrected)?.totalConfirmations).toBe(1);
  });

  it('rejects an empty confirmation before saving a statement or clearing the draft', async () => {
    const session = startReview([]);
    reviewSessionRepository.save({ ...session, statementSummary: {
      accountNumber: null, accountHolderName: null, accountType: null, bankName: 'Example',
      statementDate: '2025-01-15', statementPeriodStart: null, statementPeriodEnd: null,
      openingBalance: 100, closingBalance: 100,
    } });
    await expect(finalizeReviewImport([], dependencies)).rejects.toThrow(/no transactions/i);
    expect(useTransactionStore.getState().bankSummaries).toEqual([]);
    expect(reviewSessionRepository.load()).not.toBeNull();
  });

  it.each([false, true])('writes both corrections together and protects the import on rule failure=%s', async fail => {
    const rows = [250, 300].map(amount => makeTransaction({ id: String(amount), amount,
      description: 'Corner Cafe', merchant: 'Corner Cafe', transactionSubType: 'purchase' }));
    const session = startReview(rows);
    const reviewed = rows.map(row => row.cloneWith({ category: 'dining', categorizedBy: CategorizedBy.Manual }));
    reviewSessionRepository.save({ ...session, transactions: reviewed });
    const write = Storage.prototype.setItem;
    let count = 0;
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (this === localStorage && key === 'merchant-rule-storage') {
        count++;
        if (fail) throw new DOMException('full', 'QuotaExceededError');
      }
      write.call(this, key, value);
    });
    try {
      const result = await finalizeReviewImport(reviewed, dependencies);
      expect(result.importedCount).toBe(2);
      expect(result.learnedRuleUpdates).toBe(fail ? 0 : 2);
      if (fail) expect(result.ruleWarning).toMatch(/future transactions/);
      else expect(count).toBe(1);
      expect(reviewSessionRepository.load()).toBeNull();
      expect(useMerchantRuleStore.getState().rules.map(rule => rule.categoryVotes)).toEqual(fail ? [] : [{ dining: 2 }]);
      await useTransactionStore.persist.rehydrate();
      expect(useTransactionStore.getState().transactions.map(row => row.category.id)).toEqual(['dining', 'dining']);
    } finally { spy.mockRestore(); }
  });

  it.each(['unchanged', 'description-only', 'reverted', 'deleted', 'non-manual'] as const)(
    'does not teach a correction for a %s edit', async (scenario) => {
      const original = makeTransaction({ id: 'not-a-correction', description: 'Coffee Shop',
        transactionSubType: 'purchase', categorizedBy: CategorizedBy.AI });
      const session = startReview([original]);
      let rows = session.transactions;
      if (scenario === 'description-only') rows = [original.cloneWith({ description: 'Reviewed narration' })];
      if (scenario === 'reverted') {
        reviewSessionRepository.save({ ...session, transactions: [original.cloneWith({
          category: 'dining', categorizedBy: CategorizedBy.Manual,
        })] });
        rows = [original.cloneWith({ categorizedBy: CategorizedBy.Manual })];
      }
      if (scenario === 'deleted') {
        const retained = makeTransaction({ id: 'retained', description: 'Market', transactionSubType: 'purchase' });
        const corrected = original.cloneWith({ category: 'dining', categorizedBy: CategorizedBy.Manual });
        reviewSessionRepository.save({ ...session, transactions: [corrected, retained] });
        rows = [retained];
      }
      if (scenario === 'non-manual') rows = [original.cloneWith({ category: 'dining', categorizedBy: CategorizedBy.AI })];
      reviewSessionRepository.save({ ...session, transactions: rows });
      const result = await finalizeReviewImport(reviewSessionRepository.load()!.transactions, dependencies);
      expect(result.learnedRuleUpdates).toBe(0);
      expect(useMerchantRuleStore.getState().rules).toEqual([]);
    },
  );

  it('preserves corrected direction and subtype without learning them as merchant rules', async () => {
    const original = makeTransaction({ id: 'corrected-refund', transactionSubType: 'purchase',
      category: makeCategory('shopping'), categorizedBy: CategorizedBy.AI });
    const session = startReview([original]);
    const corrected = original.cloneWith({ type: TransactionType.Credit, transactionSubType: 'refund',
      category: 'shopping', categorizedBy: CategorizedBy.Manual, description: 'Reviewed refund' });
    reviewSessionRepository.save({ ...session, transactions: [corrected] });
    const result = await finalizeReviewImport(reviewSessionRepository.load()!.transactions, dependencies);
    expect(result.learnedRuleUpdates).toBe(0);
    expect(useMerchantRuleStore.getState().rules).toEqual([]);
    expect(useTransactionStore.getState().transactions[0].toJSON()).toMatchObject({
      ...corrected.toJSON(), sourceFileHash: 'review-correction-hash',
    });
  });

  it.each(['transaction-storage', 'credit-card-storage', 'transaction-storage-summary'])(
    'does not learn or clear review when %s persistence fails', async (boundary) => {
      const original = makeTransaction({ id: 'write-failure', description: 'Coffee Shop',
        sourceType: boundary === 'credit-card-storage' ? SourceType.CreditCard : SourceType.Bank,
        transactionSubType: 'purchase', category: makeCategory('shopping'), categorizedBy: CategorizedBy.AI });
      const session = startReview([original]);
      if (boundary === 'credit-card-storage') {
        session.statementSummary = {
          cardLastFour: '1234', cardIssuer: 'Test Bank', cardHolder: null,
          statementPeriodStart: '2025-01-01', statementPeriodEnd: '2025-01-31',
          statementDate: '2025-02-01', paymentDueDate: '2025-02-20', totalDue: 250,
          minimumDue: 25, creditLimit: 10000, availableCredit: 9750,
          previousBalance: 0, paymentsReceived: 0, purchasesAndCharges: 250,
          interestCharged: 0, lateFee: 0, otherCharges: 0, cashbackEarned: 0, rewardPoints: null,
        };
      } else if (boundary === 'transaction-storage-summary') {
        session.statementSummary = {
          statementDate: '2025-02-01', statementPeriodStart: '2025-01-01', statementPeriodEnd: '2025-01-31',
          accountNumber: null, accountHolderName: null, bankName: null, accountType: null,
          openingBalance: 500, closingBalance: 250,
        };
      }
      const corrected = original.cloneWith({ category: 'dining', categorizedBy: CategorizedBy.Manual });
      // Keep the original comparison intact here: the failure-ordering check must
      // expose premature learning independently of the autosave regression.
      reviewSessionRepository.save(session);
      const savedReview = sessionStorage.getItem('review-session-v1');
      const savedRules = localStorage.getItem('merchant-rule-storage');
      expect(savedRules).not.toBeNull();
      expect(JSON.parse(savedRules!).state.rules).toEqual([]);
      const normalWrite = Storage.prototype.setItem;
      const setItem = vi.spyOn(Storage.prototype, 'setItem');
      let transactionWrites = 0;
      setItem.mockImplementation(function (this: Storage, key, value) {
        if (this === localStorage && key === 'transaction-storage') transactionWrites++;
        if (this === localStorage && (key === boundary || (boundary === 'transaction-storage-summary' && transactionWrites === 2))) {
          throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
        }
        normalWrite.call(this, key, value);
      });
      try {
        await expect(finalizeReviewImport([corrected], dependencies)).rejects.toThrow('Storage quota exceeded');
        if (boundary === 'transaction-storage') expect(useTransactionStore.getState().transactions).toEqual([]);
        expect(useMerchantRuleStore.getState().rules).toEqual([]);
        expect(setItem).not.toHaveBeenCalledWith('merchant-rule-storage', expect.anything());
        expect(localStorage.getItem('merchant-rule-storage')).toBe(savedRules);
        expect(sessionStorage.getItem('review-session-v1')).toBe(savedReview);
      } finally {
        setItem.mockRestore();
      }
    },
  );
});

describe('toCreditCardStatement (via finalizeReviewImport)', () => {
  const defaultDependencies = {
    addTransactions: vi.fn(useTransactionStore.getState().addTransactions),
    addCreditCardStatement: vi.fn(useCreditCardStore.getState().addStatement),
  };

  beforeEach(() => {
    sessionStorage.clear();
    vi.clearAllMocks();
  });

  it('defaults cardLastFour and cardIssuer to empty string when absent', async () => {
    const reviewed = makeTransaction({ sourceType: SourceType.CreditCard, id: 'txn-1', description: 'CC', amount: 500, transactionSubType: 'purchase' });

    reviewSessionRepository.save({
      transactions: [reviewed],
      currency: INR,
      format: 'pdf',
      statementType: 'credit_card',
      fileName: 'cc.pdf',
      parseDate: new Date(),
      statementSummary: {
        statementDate: null,
        paymentDueDate: null,
        totalDue: 500,
        minimumDue: 50,
        creditLimit: 100000,
        availableCredit: 99500,
        cardLastFour: null,
        cardIssuer: '',
        cardHolder: null,
        statementPeriodStart: null,
        statementPeriodEnd: null,
        purchasesAndCharges: 500,
        paymentsReceived: 0,
        previousBalance: null, interestCharged: null, lateFee: null, otherCharges: null, cashbackEarned: null, rewardPoints: null,
      },
      warnings: [],
    });

    await finalizeReviewImport([reviewed], defaultDependencies);

    expect(defaultDependencies.addCreditCardStatement).toHaveBeenCalledWith(
      expect.objectContaining({
        cardLastFour: '',
        cardIssuer: '',
      }),
    );
  });

  it('preserves unknown financial dates rather than substituting the import date', async () => {
    const reviewed = makeTransaction({ sourceType: SourceType.CreditCard, id: 'txn-1', description: 'CC', amount: 500, transactionSubType: 'purchase' });

    reviewSessionRepository.save({
      transactions: [reviewed],
      currency: INR,
      format: 'pdf',
      statementType: 'credit_card',
      fileName: 'cc.pdf',
      parseDate: new Date(),
      statementSummary: {
        statementDate: null,
        paymentDueDate: null,
        totalDue: 500,
        minimumDue: 50,
        creditLimit: 100000,
        availableCredit: 99500,
        cardLastFour: '1234',
        cardIssuer: 'Test',
        cardHolder: null,
        statementPeriodStart: null,
        statementPeriodEnd: null,
        purchasesAndCharges: 500,
        paymentsReceived: 0,
        previousBalance: null, interestCharged: null, lateFee: null, otherCharges: null, cashbackEarned: null, rewardPoints: null,
      },
      warnings: [],
    });

    await finalizeReviewImport([reviewed], defaultDependencies);

    const call = defaultDependencies.addCreditCardStatement.mock.calls[0][0];
    expect(call.statementPeriod.start).toBeNull();
    expect(call.statementPeriod.end).toBeNull();
    expect(call.statementDate).toBeNull();
    expect(call.paymentDueDate).toBeNull();
  });

  it('preserves unknown numeric fields as null', async () => {
    const reviewed = makeTransaction({ sourceType: SourceType.CreditCard, id: 'txn-1', description: 'CC', amount: 500, transactionSubType: 'purchase' });

    reviewSessionRepository.save({
      transactions: [reviewed],
      currency: INR,
      format: 'pdf',
      statementType: 'credit_card',
      fileName: 'cc.pdf',
      parseDate: new Date(),
      statementSummary: {
        statementDate: null,
        paymentDueDate: null,
        totalDue: null,
        minimumDue: null,
        creditLimit: null,
        availableCredit: null,
        previousBalance: null,
        paymentsReceived: null,
        purchasesAndCharges: null,
        interestCharged: null,
        lateFee: null,
        otherCharges: null,
        cashbackEarned: null,
        rewardPoints: null,
        cardLastFour: '1234',
        cardIssuer: 'Test',
        cardHolder: null,
        statementPeriodStart: null,
        statementPeriodEnd: null,
      },
      warnings: [],
    });

    await finalizeReviewImport([reviewed], defaultDependencies);

    const call = defaultDependencies.addCreditCardStatement.mock.calls[0][0];
    expect(call.totalDue).toBeNull();
    expect(call.minimumDue).toBeNull();
    expect(call.creditLimit).toBeNull();
    expect(call.availableCredit).toBeNull();
    expect(call.previousBalance).toBeNull();
    expect(call.paymentsReceived).toBeNull();
    expect(call.purchasesAndCharges).toBeNull();
    expect(call.interestCharged).toBeNull();
    expect(call.lateFee).toBeNull();
    expect(call.otherCharges).toBeNull();
    expect(call.cashbackEarned).toBeNull();
    expect(call.rewardPoints).toBeUndefined();
  });

  it('keeps missing rewardPoints sub-fields unknown', async () => {
    const reviewed = makeTransaction({ sourceType: SourceType.CreditCard, id: 'txn-1', description: 'CC', amount: 500, transactionSubType: 'purchase' });

    reviewSessionRepository.save({
      transactions: [reviewed],
      currency: INR,
      format: 'pdf',
      statementType: 'credit_card',
      fileName: 'cc.pdf',
      parseDate: new Date(),
      statementSummary: {
        statementDate: '2025-10-31',
        paymentDueDate: '2025-11-25',
        totalDue: 500,
        minimumDue: 50,
        creditLimit: 100000,
        availableCredit: 99500,
        cardLastFour: '1234',
        cardIssuer: 'Test',
        cardHolder: null,
        statementPeriodStart: '2025-10-01',
        statementPeriodEnd: '2025-10-31',
        purchasesAndCharges: 500,
        paymentsReceived: 0,
        previousBalance: null, interestCharged: null, lateFee: null, otherCharges: null, cashbackEarned: null,
        rewardPoints: { opening: null, earned: null, redeemed: null, closing: null },
      },
      warnings: [],
    });

    // Reproduce a saved rewards object whose individual totals were never recorded.
    const stored = JSON.parse(sessionStorage.getItem('review-session-v1') ?? 'null');
    stored.statementSummary.rewardPoints = {};
    sessionStorage.setItem('review-session-v1', JSON.stringify(stored));

    await finalizeReviewImport([reviewed], defaultDependencies);

    const call = defaultDependencies.addCreditCardStatement.mock.calls[0][0];
    expect(call.rewardPoints).toEqual({
      openingBalance: null,
      earned: null,
      redeemed: null,
      expired: null,
      closingBalance: null,
      expiringNext: undefined,
      expiringNextDate: undefined,
    });
  });

  it('clears the import-only duplicate finding but preserves other advisories', async () => {
    const base = makeTransaction({ id: 'txn-1', description: 'Transfer', amount: 5000, transactionSubType: 'purchase' });
    const flagged = base.cloneWith({ reviewReasons: ['fingerprint_collision', 'source_line_missing'] });

    reviewSessionRepository.save({
      transactions: [flagged],
      currency: INR,
      format: 'csv',
      statementType: 'bank',
      fileName: 'test.csv',
      parseDate: new Date(),
      statementSummary: null,
      warnings: [],
    });

    const reviewed = base.cloneWith({ reviewReasons: ['fingerprint_collision', 'source_line_missing'] });
    const deps = { addTransactions: vi.fn(useTransactionStore.getState().addTransactions), addCreditCardStatement: vi.fn(useCreditCardStore.getState().addStatement) };
    await finalizeReviewImport([reviewed], deps);

    // The extraction warning ends with Review; unrelated source evidence remains.
    const [added] = useTransactionStore.getState().transactions;
    expect(added.reviewReasons).toEqual(['source_line_missing']);
  });

  it('creates bank summary for bank statements with closingBalance', async () => {
    const reviewed = makeTransaction({ id: 'txn-1', description: 'Salary', amount: 50000, type: 'credit', transactionSubType: 'income', category: makeCategory('income') });

    reviewSessionRepository.save({
      transactions: [reviewed],
      currency: INR,
      format: 'csv',
      statementType: 'bank',
      fileName: 'bank.csv',
      parseDate: new Date(),
      statementSummary: {
        statementDate: '2025-10-31',
        statementPeriodStart: '2025-10-01',
        statementPeriodEnd: '2025-10-31',
        accountNumber: '1234567890',
        accountHolderName: 'John Doe',
        bankName: 'Test Bank',
        accountType: 'savings',
        openingBalance: 10000,
        closingBalance: 60000,
      },
      warnings: [],
    });

    const addBankSummary = vi.fn(useTransactionStore.getState().addBankSummary);
    await finalizeReviewImport([reviewed], { addTransactions: vi.fn(useTransactionStore.getState().addTransactions), addBankSummary });

    expect(addBankSummary).toHaveBeenCalledWith(
      expect.objectContaining({
        accountNumber: '1234567890',
        bankName: 'Test Bank',
        openingBalance: 10000,
        closingBalance: 60000,
      }),
    );
  });

  it('skips bank summary when addBankSummary dependency is absent', async () => {
    const reviewed = makeTransaction({ id: 'txn-1', description: 'Salary', amount: 50000, type: 'credit', transactionSubType: 'income', category: makeCategory('income') });

    reviewSessionRepository.save({
      transactions: [reviewed],
      currency: INR,
      format: 'csv',
      statementType: 'bank',
      fileName: 'bank.csv',
      parseDate: new Date(),
      statementSummary: {
        statementDate: '2025-10-31',
        statementPeriodStart: '2025-10-01',
        statementPeriodEnd: '2025-10-31',
        accountNumber: null,
        accountHolderName: null,
        bankName: null,
        accountType: null,
        openingBalance: 0,
        closingBalance: 50000,
      },
      warnings: [],
    });

    useTransactionStore.setState({ transactions: [], bankSummaries: [] });
    const result = await finalizeReviewImport([reviewed], { addTransactions: useTransactionStore.getState().addTransactions });
    expect(result.importedCount).toBe(1);
    expect(useTransactionStore.getState().transactions.map(row => row.toJSON())).toEqual([reviewed.toJSON()]);
    expect(useTransactionStore.getState().bankSummaries).toEqual([]);
    expect(reviewSessionRepository.load()).toBeNull();
  });

  it('skips credit card statement when addCreditCardStatement dependency is absent', async () => {
    const reviewed = makeTransaction({ sourceType: SourceType.CreditCard, id: 'txn-1', description: 'CC', amount: 500, transactionSubType: 'purchase' });

    reviewSessionRepository.save({
      transactions: [reviewed],
      currency: INR,
      format: 'pdf',
      statementType: 'credit_card',
      fileName: 'cc.pdf',
      parseDate: new Date(),
      statementSummary: {
        statementDate: '2025-10-31',
        paymentDueDate: '2025-11-25',
        totalDue: 500,
        minimumDue: 50,
        creditLimit: 100000,
        availableCredit: 99500,
        cardLastFour: '1234',
        cardIssuer: 'Test',
        cardHolder: null,
        statementPeriodStart: '2025-10-01',
        statementPeriodEnd: '2025-10-31',
        purchasesAndCharges: 500,
        paymentsReceived: 0,
        previousBalance: null, interestCharged: null, lateFee: null, otherCharges: null, cashbackEarned: null, rewardPoints: null,
      },
      warnings: [],
    });

    useTransactionStore.setState({ transactions: [], bankSummaries: [] });
    useCreditCardStore.setState({ statements: [] });
    const result = await finalizeReviewImport([reviewed], { addTransactions: useTransactionStore.getState().addTransactions });
    expect(result.importedCount).toBe(1);
    expect(useTransactionStore.getState().transactions.map(row => row.toJSON())).toEqual([reviewed.toJSON()]);
    expect(useCreditCardStore.getState().statements).toEqual([]);
    expect(reviewSessionRepository.load()).toBeNull();
  });
});
