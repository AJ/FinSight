import { describe, it, expect } from 'vitest';
import {
  computeFlowMetrics,
  computeSpendByCategory,
  computeUtilization,
  analyzeNetPosition,
  outstandingByCard,
  mostRecentPerCard,
  outstandingOf,
  cardAmountCoverage,
} from '@/lib/analytics/aggregation';
import { computeCardActivity, computeCardFeeActivity } from '@/lib/analytics';
import { makeTransaction, makeCategory } from '@tests/unit/factories';
import { SourceType, TransactionType } from '@/types';
import { calendarDateKey } from '@/lib/dateFormatter';
import type { CreditCardStatement } from '@/types/creditCard';
import type { BankStatementSummary } from '@/models/BankStatementSummary';

const period = { start: new Date('2025-01-01'), end: new Date('2025-12-31') };

describe('computeCardFeeActivity', () => {
  const fee = (input: Parameters<typeof makeTransaction>[0] = {}) => makeTransaction({
    date: '2025-06-01', sourceType: SourceType.CreditCard, type: 'debit', transactionSubType: 'charge',
    category: makeCategory('fees'), amount: 1000, ...input,
  });

  it('nets both fee subtypes and fee credits while keeping taxes unlinked and other activity excluded', () => {
    const rows = [fee({ id: 'annual', transactionSubType: 'bank_charge' }),
      fee({ id: 'markup', amount: 200 }), fee({ id: 'credit', type: 'credit', transactionSubType: 'refund', amount: 500 }),
      fee({ id: 'tax', category: makeCategory('taxes'), amount: 36 }),
      fee({ id: 'tax-credit', category: makeCategory('taxes'), type: 'credit', transactionSubType: 'refund', amount: 10 }),
      fee({ id: 'purchase', transactionSubType: 'purchase', category: makeCategory('shopping'), description: 'ANNUAL FEE in merchant description' }),
      fee({ id: 'bank', sourceType: SourceType.Bank }), fee({ id: 'outside', date: '2024-06-01' }),
      fee({ id: 'zero', amount: 0 }), fee({ id: 'refund-other', type: 'credit', transactionSubType: 'refund', category: makeCategory('other') }),
      fee({ id: 'payment', type: 'credit', transactionSubType: 'debt', category: makeCategory('cc_bill_payment') }),
      fee({ id: 'cashback', type: 'credit', transactionSubType: 'rewards', category: makeCategory('cashback') }),
    ];
    const before = rows.map(row => row.toJSON());
    const result = computeCardFeeActivity(rows, period);
    expect(result.feeRows.map(row => row.id)).toEqual(['annual', 'markup', 'credit']);
    expect(result.taxRows.map(row => row.id)).toEqual(['tax', 'tax-credit']);
    expect(result).toMatchObject({ debits: 1200, credits: 500, net: 700 });
    expect(rows.map(row => row.toJSON())).toEqual(before);
  });

  it('retains zero-net activity and credit-only periods without guessing a reversal link', () => {
    const rows = [fee(), fee({ type: 'credit', transactionSubType: 'refund' })];
    expect(computeCardFeeActivity(rows, period)).toMatchObject({ debits: 1000, credits: 1000, net: 0 });
    expect(computeCardFeeActivity([rows[1]], period)).toMatchObject({ debits: 0, credits: 1000, net: -1000 });
    expect(computeCardFeeActivity([fee({ amount: 0 })], period).feeRows).toHaveLength(0);
  });

  it('includes exact endpoints, excludes adjacent instants and rejects an invalid range', () => {
    const rows = [-1, 0, 1, 2].map((offset, index) => fee({ id: String(index) }).cloneWith({ date: new Date(1000 + offset).toISOString() }));
    expect(computeCardFeeActivity(rows, { start: new Date(1000), end: new Date(1001) }).feeRows.map(row => row.id)).toEqual(['1', '2']);
    expect(() => computeCardFeeActivity(rows, { start: new Date(1001), end: new Date(1000) })).toThrow('start must not');
    expect(() => computeCardFeeActivity(rows, { start: new Date(NaN), end: new Date(1000) })).toThrow('valid start');
  });
});

describe('computeCardActivity', () => {
  it.each([null, undefined, 'invalid'])('keeps invalid type %s out of both totals while counting valid unclassified activity', type => {
    const card = makeTransaction({ date: '2025-06-01', sourceType: SourceType.CreditCard,
      type: 'debit', transactionSubType: 'purchase', amount: 150 });
    const credit = card.cloneWith({ id: 'credit', type: TransactionType.Credit, amount: 30 });
    Object.defineProperty(credit, 'transactionSubType', { value: undefined });
    const invalid = card.cloneWith({ id: 'bad', amount: 900, transactionSubType: 'adjustment', category: 'adjustment' });
    Object.defineProperty(invalid, 'type', { value: type });
    const activity = computeCardActivity([card, invalid, credit], period);
    expect(activity).toMatchObject({ totalDebits: 150, totalCredits: 30, netActivity: 120, count: 3,
      invalidTypeCount: 1, credits: { unclassified: { amount: 30, count: 1 } } });
    expect(activity.breakdown.reduce((count, detail) => count + detail.count, 0)).toBe(2);
    expect(computeCardFeeActivity([invalid], period)).toMatchObject({ feeRows: [], taxRows: [] });
  });
  it('reconciles all nine card rows without adding explanatory spending twice', () => {
    const rows = [
      ['debit', 'purchase', 'shopping', 1200], ['debit', 'charge', 'taxes', 24],
      ['debit', 'interest', 'interest', 6], ['debit', 'withdrawal', 'cash_withdrawal', 200],
      ['credit', 'refund', 'shopping', 100], ['credit', 'rewards', 'cashback', 20],
      ['credit', 'debt', 'cc_bill_payment', 800], ['debit', 'adjustment', 'adjustment', 10],
      ['credit', 'adjustment', 'adjustment', 5],
    ] as const;
    const transactions = rows.map(([type, transactionSubType, category, amount], index) => makeTransaction({
      id: `card-${index}`, type, transactionSubType, category: makeCategory(category), amount,
      date: '2025-06-01', sourceType: SourceType.CreditCard,
    }));
    const before = transactions.map(row => row.toJSON());
    const result = computeCardActivity(transactions, period);
    expect(result).toMatchObject({ totalDebits: 1440, totalCredits: 925, netActivity: 515, count: 9,
      debits: { spending: { amount: 1406, count: 3 }, taxes: { amount: 24, count: 1 },
        bankCharges: { amount: 0, count: 0 }, adjustment: { amount: 10, count: 1 } },
      credits: { refund: { amount: 100, count: 1 }, cashback: { amount: 20, count: 1 },
        billPayment: { amount: 800, count: 1 }, adjustment: { amount: 5, count: 1 } } });
    expect(Object.values(result.debits).reduce((sum, group) => sum + group.amount, 0)).toBe(1440);
    expect(Object.values(result.credits).reduce((sum, group) => sum + group.amount, 0)).toBe(925);
    expect(result.breakdown.reduce((sum, group) => sum + group.count, 0)).toBe(9);
    const spending = computeFlowMetrics(transactions, period, 'credit_card');
    expect(result.debits.spending.amount + result.debits.taxes.amount + result.debits.bankCharges.amount).toBe(spending.grossSpend);
    expect(spending.spend).toBe(1310);
    expect(transactions.map(row => row.toJSON())).toEqual(before);
  });

  it('separates taxes, issuer fees and other charge fees using saved classifications, not descriptions', () => {
    const classifications = [['charge', 'taxes', 18], ['bank_charge', 'fees', 100],
      ['charge', 'fees', 50], ['purchase', 'shopping', 200]] as const;
    const rows = classifications.map(([transactionSubType, category, amount]) => makeTransaction({
      type: 'debit', transactionSubType, category: makeCategory(category), amount,
      description: 'GST FEE REFUND', sourceType: SourceType.CreditCard, date: '2025-06-01',
    }));
    const result = computeCardActivity(rows, period);
    expect(result.totalDebits).toBe(368);
    expect(result.debits.taxes).toEqual({ amount: 18, count: 1 });
    expect(result.debits.bankCharges).toEqual({ amount: 150, count: 2 });
    expect(result.debits.spending).toEqual({ amount: 200, count: 1 });
    expect(result.breakdown.filter(group => group.group === 'bankCharges')).toHaveLength(2);
  });

  it('retains unsupported and missing classifications without inventing bill payments or cashback', () => {
    const makeCard = (input: Parameters<typeof makeTransaction>[0]) => makeTransaction({ ...input, date: '2025-06-01', sourceType: SourceType.CreditCard });
    const missing = makeCard({ amount: 7, type: 'debit' });
    Object.defineProperty(missing, 'transactionSubType', { value: undefined });
    const missingCredit = makeCard({ amount: 9, type: 'credit' });
    Object.defineProperty(missingCredit, 'transactionSubType', { value: undefined });
    const rows = [missing, missingCredit,
      makeCard({ amount: 30, type: 'credit', transactionSubType: 'income', category: makeCategory('income') }),
      makeCard({ amount: 40, type: 'credit', transactionSubType: 'interest', category: makeCategory('interest') }),
      makeCard({ amount: 50, type: 'credit', transactionSubType: 'debt', category: makeCategory('loans') }),
      makeCard({ amount: 60, type: 'debit', transactionSubType: 'self_transfer', category: makeCategory('transfer') }),
      makeCard({ amount: 80, type: 'debit', transactionSubType: 'refund', category: makeCategory('shopping') }),
    ];
    const result = computeCardActivity(rows, period);
    expect(result).toMatchObject({ totalDebits: 147, totalCredits: 129, netActivity: 18, count: 7,
      debits: { unclassified: { amount: 7, count: 1 }, remaining: { amount: 140, count: 2 } },
      credits: { unclassified: { amount: 9, count: 1 }, remaining: { amount: 120, count: 3 }, billPayment: { amount: 0 }, cashback: { amount: 0 } } });
    expect(result.breakdown).toContainEqual({ direction: 'debit', group: 'unclassified', subtype: undefined, category: 'shopping', amount: 7, count: 1 });
    expect(computeFlowMetrics(rows, period, 'credit_card').inflow).toBe(0);
  });

  it('honors source and inclusive date boundaries; counts zero amounts and preserves negative net activity', () => {
    const scope = { start: new Date('2025-06-01'), end: new Date('2025-06-02') };
    const invalidDate = makeTransaction({ sourceType: SourceType.CreditCard, amount: 1000 });
    Object.defineProperty(invalidDate, 'date', { value: new Date(NaN) });
    const missingSource = makeTransaction({ date: scope.start, amount: 1000 });
    Object.defineProperty(missingSource, 'sourceType', { value: undefined });
    const rows = [
      makeTransaction({ sourceType: SourceType.CreditCard, date: scope.start, amount: -10, type: 'debit', transactionSubType: 'purchase' }),
      makeTransaction({ sourceType: SourceType.CreditCard, date: scope.end, amount: -20, type: 'credit', transactionSubType: 'refund' }),
      makeTransaction({ sourceType: SourceType.CreditCard, date: scope.start, amount: 0, type: 'debit', transactionSubType: 'purchase' }),
      makeTransaction({ sourceType: SourceType.CreditCard, date: new Date(scope.end.getTime() + 1), amount: 500 }),
      makeTransaction({ sourceType: SourceType.CreditCard, date: new Date(scope.start.getTime() - 1), amount: 500 }),
      makeTransaction({ sourceType: SourceType.Bank, date: scope.start, amount: 1000 }),
      invalidDate,
      missingSource,
    ];
    const result = computeCardActivity(rows, scope);
    expect(result).toMatchObject({ totalDebits: 10, totalCredits: 20, netActivity: -10, count: 3,
      debits: { spending: { amount: 10, count: 2 } } });
    expect(computeCardActivity([...rows].reverse(), scope)).toEqual(result);
  });

  it('returns zero totals for no card activity and rejects invalid periods', () => {
    expect(computeCardActivity([], period)).toMatchObject({ totalDebits: 0, totalCredits: 0, netActivity: 0, count: 0, breakdown: [] });
    expect(() => computeCardActivity([], { start: period.end, end: period.start })).toThrow('start must not be after');
    expect(() => computeCardActivity([], { start: new Date(NaN), end: period.end })).toThrow('valid start and end');
  });

  it('merges matching classification details while retaining separate categories and row counts', () => {
    const rows = [['shopping', 10], ['shopping', 20], ['groceries', 30]] as const;
    const result = computeCardActivity(rows.map(([category, amount]) => makeTransaction({
      sourceType: SourceType.CreditCard, date: '2025-06-01', type: 'debit', transactionSubType: 'purchase',
      category: makeCategory(category), amount,
    })), period);
    expect(result.breakdown).toEqual([
      { direction: 'debit', group: 'spending', subtype: 'purchase', category: 'groceries', amount: 30, count: 1 },
      { direction: 'debit', group: 'spending', subtype: 'purchase', category: 'shopping', amount: 30, count: 2 },
    ]);
    expect(result.debits.spending).toEqual({ amount: 60, count: 3 });
    const empty = computeCardActivity([], period);
    empty.debits.spending.amount = 100;
    expect(empty.debits.taxes.amount).toBe(0);
    expect(computeCardActivity([], period).debits.spending.amount).toBe(0);
  });
});

describe('computeFlowMetrics', () => {
  it('reconciles card spending components independently of payments and adjustments', () => {
    const rows = [
      ['debit', 'purchase', 'shopping', 1200], ['debit', 'charge', 'fees', 24],
      ['debit', 'interest', 'interest', 6], ['debit', 'withdrawal', 'cash_withdrawal', 200],
      ['credit', 'refund', 'shopping', 100], ['credit', 'rewards', 'cashback', 20],
      ['credit', 'debt', 'cc_bill_payment', 800], ['debit', 'adjustment', 'adjustment', 10],
      ['credit', 'adjustment', 'adjustment', 5],
    ] as const;
    const transactions = rows.map(([type, transactionSubType, category, amount]) => makeTransaction({
      type, transactionSubType, category: makeCategory(category), amount, date: '2025-02-01', sourceType: SourceType.CreditCard,
    }));
    const before = transactions.map(t => t.toJSON());
    expect(computeFlowMetrics(transactions, period, 'credit_card')).toMatchObject({
      grossSpend: 1430, spendRefunds: 100, cardCashback: 20, spend: 1310,
      inflow: 0, income: 0, outflow: 0, investment: 0, debtPayments: 0, ncf: 0,
    });
    const bankRows = [
      makeTransaction({ type: 'debit', transactionSubType: 'purchase', amount: 1000, date: '2025-02-01' }),
      makeTransaction({ type: 'debit', transactionSubType: 'withdrawal', category: makeCategory('cash_withdrawal'), amount: 500, date: '2025-02-01' }),
      makeTransaction({ type: 'credit', transactionSubType: 'refund', amount: 100, date: '2025-02-01' }),
      makeTransaction({ type: 'credit', transactionSubType: 'rewards', category: makeCategory('cashback'), amount: 20, date: '2025-02-01' }),
    ];
    expect(computeFlowMetrics([...transactions, ...bankRows], period)).toMatchObject({
      grossSpend: 2930, spendRefunds: 200, cardCashback: 20, spend: 2710,
    });
    expect(transactions.map(t => t.toJSON())).toEqual(before);
  });

  it('retains negative spending without allocating general cashback to categories', () => {
    const transactions = [
      makeTransaction({ type: 'debit', transactionSubType: 'purchase', category: makeCategory('shopping'), amount: 100, date: '2025-02-01', sourceType: SourceType.CreditCard }),
      makeTransaction({ type: 'credit', transactionSubType: 'refund', category: makeCategory('shopping'), amount: 150, date: '2025-02-01', sourceType: SourceType.CreditCard }),
      makeTransaction({ type: 'credit', transactionSubType: 'rewards', category: makeCategory('cashback'), amount: 10, date: '2025-02-01', sourceType: SourceType.CreditCard }),
    ];
    expect(computeFlowMetrics(transactions, period)).toMatchObject({ grossSpend: 100, spendRefunds: 150, cardCashback: 10, spend: -60 });
    expect(computeSpendByCategory(transactions, period)).toEqual([{ category: 'shopping', amount: -50 }]);
  });

  it('does not guess a misclassified purchase credit into a refund from its description', () => {
    const transaction = makeTransaction({ description: 'Cashback refund', type: 'credit', transactionSubType: 'purchase', amount: 100, date: '2025-02-01', sourceType: SourceType.CreditCard });
    expect(computeFlowMetrics([transaction], period)).toMatchObject({ grossSpend: 0, spendRefunds: 0, cardCashback: 0, spend: 0 });
    expect(computeSpendByCategory([transaction], period)).toEqual([]);
  });

  it('excludes a bank/card bill-payment pair from spending together and separately', () => {
    const bank = makeTransaction({ type: 'debit', transactionSubType: 'debt', category: makeCategory('cc_bill_payment'), amount: 800, date: '2025-02-01', sourceType: SourceType.Bank });
    const card = makeTransaction({ type: 'credit', transactionSubType: 'debt', category: makeCategory('cc_bill_payment'), amount: 800, date: '2025-02-01', sourceType: SourceType.CreditCard });
    for (const transactions of [[bank], [card], [bank, card]]) {
      expect(computeFlowMetrics(transactions, period)).toMatchObject({ grossSpend: 0, spendRefunds: 0, cardCashback: 0, spend: 0 });
    }
    expect(computeFlowMetrics([bank, card], period)).toMatchObject({ outflow: 800, debtPayments: 800, ncf: -800 });
  });

  it('matches the agreed bank accounting example without mutating saved rows', () => {
    const rows = [
      ['credit', 'income', 'income', 10000], ['debit', 'purchase', 'shopping', 1000],
      ['debit', 'withdrawal', 'cash_withdrawal', 500], ['debit', 'investment', 'investment', 2000],
      ['debit', 'debt', 'cc_bill_payment', 1200], ['credit', 'refund', 'shopping', 100],
      ['credit', 'rewards', 'cashback', 20], ['debit', 'adjustment', 'adjustment', 30],
      ['credit', 'adjustment', 'adjustment', 10],
    ] as const;
    const transactions = rows.map(([type, transactionSubType, category, amount]) => makeTransaction({
      type, transactionSubType, category: makeCategory(category), amount, date: '2025-02-01', sourceType: SourceType.Bank,
    }));
    const before = transactions.map(t => t.toJSON());
    expect(computeFlowMetrics(transactions, period, 'bank')).toMatchObject({
      inflow: 10130, outflow: 4730, ncf: 5400, income: 10000, investment: 2000, debtPayments: 1200, spend: 1400,
    });
    expect(transactions.map(t => t.toJSON())).toEqual(before);
  });

  it('counts whole investment receipts as inflow and only explicit dividends/interest as income', () => {
    const rows = [
      ['debit', 'investment', 'investment', 1000], ['credit', 'investment', 'investment', 1100],
      ['credit', 'investment', 'loans', 220], ['credit', 'investment', 'dividends', 30],
      ['credit', 'interest', 'interest', 10],
    ] as const;
    const transactions = rows.map(([type, transactionSubType, category, amount]) => makeTransaction({
      type, transactionSubType, category: makeCategory(category), amount, date: '2025-02-01', sourceType: SourceType.Bank,
    }));
    expect(computeFlowMetrics(transactions, period)).toMatchObject({
      inflow: 1360, outflow: 1000, ncf: 360, income: 40, investment: 1000, debtPayments: 0, spend: 0,
    });
  });

  it('includes ATM withdrawals and debit interest once, excluding own transfers and out-of-period rows', () => {
    const transactions = [
      makeTransaction({ type: 'debit', transactionSubType: 'withdrawal', category: makeCategory('cash_withdrawal'), amount: 500, date: '2025-02-01' }),
      makeTransaction({ type: 'debit', transactionSubType: 'interest', category: makeCategory('interest'), amount: 30, date: '2025-02-01' }),
      makeTransaction({ type: 'debit', transactionSubType: 'self_transfer', category: makeCategory('transfer'), amount: 400, date: '2025-02-01' }),
      makeTransaction({ type: 'credit', transactionSubType: 'self_transfer', category: makeCategory('transfer'), amount: 400, date: '2025-02-01' }),
      makeTransaction({ type: 'credit', transactionSubType: 'income', category: makeCategory('income'), amount: 1000, date: '2024-02-01' }),
    ];
    expect(computeFlowMetrics(transactions, period)).toMatchObject({
      inflow: 0, income: 0, outflow: 530, spend: 530, ncf: -530,
    });
  });

  it('a refund-only bank period has positive inflow, zero outflow and negative spending', () => {
    const transaction = makeTransaction({ amount: 200, type: 'credit', transactionSubType: 'refund', category: makeCategory('shopping'), date: '2025-02-01' });
    expect(computeFlowMetrics([transaction], period)).toMatchObject({ inflow: 200, income: 0, outflow: 0, spend: -200, ncf: 200 });
  });

  it.each(['all', 'credit_card'] as const)('card-only %s scope has no bank cash flow, including misclassified bill credits', scope => {
    const rows = [
      ['purchase', 'debit', 'shopping', 500], ['refund', 'credit', 'shopping', 100],
      ['income', 'credit', 'income', 800], ['rewards', 'credit', 'cashback', 20],
      ['interest', 'credit', 'interest', 5], ['adjustment', 'credit', 'adjustment', 10],
      ['investment', 'debit', 'investment', 400], ['investment', 'credit', 'investment', 450],
      ['debt', 'credit', 'cc_bill_payment', 800],
    ] as const;
    const transactions = rows.map(([transactionSubType, type, category, amount]) => makeTransaction({
      transactionSubType, type, category: makeCategory(category), amount, date: '2025-02-01', sourceType: SourceType.CreditCard,
    }));
    expect(computeFlowMetrics(transactions, period, scope)).toMatchObject({
      inflow: 0, income: 0, outflow: 0, investment: 0, debtPayments: 0, ncf: 0, spend: 380,
    });
  });

  it('adding card activity leaves bank cash-flow totals unchanged while including card spending', () => {
    const bankRows = [
      makeTransaction({ amount: 1000, type: 'credit', transactionSubType: 'income', category: makeCategory('income'), date: '2025-02-01', sourceType: SourceType.Bank }),
      makeTransaction({ amount: 200, type: 'debit', transactionSubType: 'purchase', date: '2025-02-01', sourceType: SourceType.Bank }),
      makeTransaction({ amount: 800, type: 'debit', transactionSubType: 'debt', category: makeCategory('cc_bill_payment'), date: '2025-02-01', sourceType: SourceType.Bank }),
    ];
    const cardRows = [
      ['purchase', 'debit', 'shopping', 500], ['refund', 'credit', 'shopping', 100],
      ['income', 'credit', 'income', 800], ['rewards', 'credit', 'cashback', 20],
      ['investment', 'debit', 'investment', 400], ['investment', 'credit', 'investment', 450],
    ] as const;
    const mixed = [...bankRows, ...cardRows.map(([transactionSubType, type, category, amount]) => makeTransaction({
      transactionSubType, type, category: makeCategory(category), amount, date: '2025-02-01', sourceType: SourceType.CreditCard,
    }))];
    expect(computeFlowMetrics(bankRows, period)).toMatchObject({ inflow: 1000, outflow: 1000, investment: 0, debtPayments: 800, ncf: 0, spend: 200 });
    expect(computeFlowMetrics(mixed, period)).toMatchObject({ inflow: 1000, outflow: 1000, investment: 0, debtPayments: 800, ncf: 0, spend: 580 });
  });

  it('missing-source rows cannot contribute as bank activity', () => {
    const transaction = makeTransaction({ amount: 1000, type: 'credit', transactionSubType: 'income', category: makeCategory('income'), date: '2025-02-01' });
    Object.defineProperty(transaction, 'sourceType', { value: undefined });
    expect(computeFlowMetrics([transaction], period)).toMatchObject({ inflow: 0, outflow: 0, ncf: 0 });
  });

  it('keeps multiple refunds, investments and debt payments distinct within one bank period', () => {
    const entries = [
      ['debit', 'purchase', 'shopping', 10000], ['credit', 'refund', 'shopping', 2000],
      ['credit', 'refund', 'shopping', 500], ['credit', 'refund', 'shopping', 1000],
      ['debit', 'investment', 'investment', 5000], ['debit', 'investment', 'investment', 10000],
      ['debit', 'debt', 'cc_bill_payment', 30000], ['debit', 'debt', 'loans', 15000],
    ] as const;
    const rows = entries.map(([type, transactionSubType, category, amount], i) =>
      makeTransaction({ id: String(i), date: '2025-05-01', type, transactionSubType, category: makeCategory(category), amount }));
    expect(computeFlowMetrics(rows, period)).toEqual({
      inflow: 3500, income: 0, outflow: 70000, investment: 15000, debtPayments: 45000,
      grossSpend: 10000, spendRefunds: 3500, cardCashback: 0, spend: 6500, ncf: -66500,
    });
    expect(computeSpendByCategory(rows, period)).toEqual([{ category: 'shopping', amount: 6500 }]);
  });

  it('empty input → all zeros', () => {
    const m = computeFlowMetrics([], period);
    expect(m).toEqual({
      grossSpend: 0, spendRefunds: 0, cardCashback: 0, income: 0,
      inflow: 0, outflow: 0, spend: 0, investment: 0, debtPayments: 0, ncf: 0,
    });
  });

  it('a bank purchase is both outflow and spend; NCF = inflow − outflow', () => {
    const txns = [
      makeTransaction({ amount: 1000, type: 'credit', transactionSubType: 'income', category: makeCategory('income'), date: '2025-02-01', sourceType: SourceType.Bank }),
      makeTransaction({ amount: 300, type: 'debit', transactionSubType: 'purchase', date: '2025-02-02', sourceType: SourceType.Bank }),
    ];
    const m = computeFlowMetrics(txns, period);
    expect(m.inflow).toBe(1000);
    expect(m.outflow).toBe(300);
    expect(m.spend).toBe(300);
    expect(m.ncf).toBe(700);
  });

  it('REGRESSION: a CC purchase paid from the bank is NOT double-counted (₹300, not ₹600)', () => {
    // Old model: CC purchase → outflow AND bank payment → debtPayments, both subtracted in NCF → −600.
    const txns = [
      makeTransaction({ amount: 300, type: 'debit', transactionSubType: 'purchase', date: '2025-02-01', sourceType: SourceType.CreditCard }),
      makeTransaction({ amount: 300, type: 'debit', transactionSubType: 'debt', category: makeCategory('cc_bill_payment'), date: '2025-02-05', sourceType: SourceType.Bank }),
    ];
    const m = computeFlowMetrics(txns, period);
    expect(m.spend).toBe(300); // the card swipe counts once as consumption
    expect(m.outflow).toBe(300); // only the bank-side payment is cash out
    expect(m.debtPayments).toBe(300);
    expect(m.ncf).toBe(-300); // NOT -600
  });

  it('bank refunds are inflow and reduce spending without reducing outflow', () => {
    const txns = [
      makeTransaction({ amount: 500, type: 'debit', transactionSubType: 'purchase', date: '2025-02-01', sourceType: SourceType.Bank }),
      makeTransaction({ amount: 200, type: 'credit', transactionSubType: 'refund', date: '2025-02-03', sourceType: SourceType.Bank }),
    ];
    const m = computeFlowMetrics(txns, period);
    expect(m.inflow).toBe(200);
    expect(m.outflow).toBe(500);
    expect(m.spend).toBe(300);
    expect(m.ncf).toBe(-300);
    expect(m.income).toBe(0);
  });

  it('bank cashback is inflow, not income or a spending/outflow deduction', () => {
    const txns = [
      makeTransaction({ amount: 1000, type: 'credit', transactionSubType: 'income', category: makeCategory('income'), date: '2025-02-01', sourceType: SourceType.Bank }),
      makeTransaction({ amount: 300, type: 'credit', transactionSubType: 'rewards', category: makeCategory('cashback'), date: '2025-02-02', sourceType: SourceType.Bank }),
      makeTransaction({ amount: 1000, type: 'debit', transactionSubType: 'purchase', date: '2025-02-03', sourceType: SourceType.Bank }),
    ];
    const m = computeFlowMetrics(txns, period);
    expect(m.income).toBe(1000);
    expect(m.inflow).toBe(1300);
    expect(m.outflow).toBe(1000);
    expect(m.spend).toBe(1000);
    expect(m.ncf).toBe(300);
  });

  it('investments and debt payments are counted in outflow (so NCF subtracts them once)', () => {
    const txns = [
      makeTransaction({ amount: 1000, type: 'credit', transactionSubType: 'income', category: makeCategory('income'), date: '2025-02-01', sourceType: SourceType.Bank }),
      makeTransaction({ amount: 400, type: 'debit', transactionSubType: 'investment', category: makeCategory('investment'), date: '2025-02-02', sourceType: SourceType.Bank }),
      makeTransaction({ amount: 200, type: 'debit', transactionSubType: 'debt', category: makeCategory('cc_bill_payment'), date: '2025-02-03', sourceType: SourceType.Bank }),
    ];
    const m = computeFlowMetrics(txns, period);
    expect(m.investment).toBe(400);
    expect(m.debtPayments).toBe(200);
    expect(m.outflow).toBe(600); // investment + debt payment both carry the outflow role
    expect(m.ncf).toBe(400); // 1000 − 600
  });

  it('source filter: credit_card scope sees only CC spend, no bank outflow', () => {
    const txns = [
      makeTransaction({ amount: 300, type: 'debit', transactionSubType: 'purchase', date: '2025-02-01', sourceType: SourceType.CreditCard }),
      makeTransaction({ amount: 500, type: 'debit', transactionSubType: 'purchase', date: '2025-02-01', sourceType: SourceType.Bank }),
    ];
    const m = computeFlowMetrics(txns, period, 'credit_card');
    expect(m.spend).toBe(300);
    expect(m.outflow).toBe(0); // no bank cash moved within CC scope
  });

  it('transactions outside the period are ignored', () => {
    const txns = [
      makeTransaction({ amount: 1000, type: 'credit', transactionSubType: 'income', category: makeCategory('income'), date: '2024-01-01', sourceType: SourceType.Bank }),
    ];
    expect(computeFlowMetrics(txns, period).inflow).toBe(0);
  });

  it('investment proceeds are whole receipts, not calculated earnings', () => {
    // Invest ₹50k (cash out), FD matures returning ₹55k (cash in). Net cash flow must be +₹5k.
    const txns = [
      makeTransaction({ amount: 50000, type: 'debit', transactionSubType: 'investment', category: makeCategory('investment'), date: '2025-02-01', sourceType: SourceType.Bank }),
      makeTransaction({ amount: 55000, type: 'credit', transactionSubType: 'investment', category: makeCategory('investment'), date: '2025-03-01', sourceType: SourceType.Bank }),
    ];
    const m = computeFlowMetrics(txns, period);
    expect(m.inflow).toBe(55000); // the maturity is money in
    expect(m.investment).toBe(50000); // only the debit (money put into assets)
    expect(m.outflow).toBe(50000); // only the debit left the bank
    expect(m.ncf).toBe(5000); // cash-flow difference, not a calculation of interest or profit
    expect(m.income).toBe(0);
  });
});

describe('shared period validation and boundaries', () => {
  it.each([
    { start: new Date('invalid'), end: new Date('2025-01-31') },
    { start: new Date('2025-01-01'), end: new Date('invalid') },
    { start: new Date('2025-02-01'), end: new Date('2025-01-01') },
  ])('rejects invalid or reversed periods even with no rows: %o', invalidPeriod => {
    expect(() => computeFlowMetrics([], invalidPeriod)).toThrow(/Analytics period/);
    expect(() => computeSpendByCategory([], invalidPeriod)).toThrow(/Analytics period/);
  });

  it('includes both exact endpoints and excludes credits one millisecond outside the period', () => {
    const start = new Date(2025, 0, 1);
    const end = new Date(2025, 0, 31, 23, 59, 59, 999);
    const transactions = [
      makeTransaction({ type: 'debit', transactionSubType: 'purchase', category: makeCategory('shopping'), amount: 100, date: start, sourceType: SourceType.CreditCard }),
      makeTransaction({ type: 'credit', transactionSubType: 'refund', category: makeCategory('shopping'), amount: 20, date: end, sourceType: SourceType.CreditCard }),
      makeTransaction({ type: 'credit', transactionSubType: 'rewards', category: makeCategory('cashback'), amount: 5, date: end, sourceType: SourceType.CreditCard }),
      makeTransaction({ type: 'credit', transactionSubType: 'refund', category: makeCategory('shopping'), amount: 1000, date: new Date(start.getTime() - 1), sourceType: SourceType.CreditCard }),
      makeTransaction({ type: 'credit', transactionSubType: 'rewards', category: makeCategory('cashback'), amount: 2000, date: new Date(end.getTime() + 1), sourceType: SourceType.CreditCard }),
    ];
    expect(computeFlowMetrics(transactions, { start, end })).toMatchObject({ grossSpend: 100, spendRefunds: 20, cardCashback: 5, spend: 75 });
    expect(computeSpendByCategory(transactions, { start, end })).toEqual([{ category: 'shopping', amount: 80 }]);
    expect(computeFlowMetrics(transactions, { start: end, end })).toMatchObject({ grossSpend: 0, spendRefunds: 20, cardCashback: 5, spend: -25 });
  });
});

describe('computeSpendByCategory', () => {
  it('sums spend by category, net of spendOffset refunds', () => {
    const txns = [
      makeTransaction({ amount: 100, type: 'debit', transactionSubType: 'purchase', date: '2025-02-01', sourceType: SourceType.Bank, category: makeCategory('groceries') }),
      makeTransaction({ amount: 50, type: 'debit', transactionSubType: 'purchase', date: '2025-02-02', sourceType: SourceType.Bank, category: makeCategory('groceries') }),
      makeTransaction({ amount: 20, type: 'credit', transactionSubType: 'refund', date: '2025-02-03', sourceType: SourceType.Bank, category: makeCategory('groceries') }),
      makeTransaction({ amount: 80, type: 'debit', transactionSubType: 'purchase', date: '2025-02-04', sourceType: SourceType.Bank, category: makeCategory('dining') }),
    ];
    expect(computeSpendByCategory(txns, period)).toEqual([
      { category: 'groceries', amount: 130 },
      { category: 'dining', amount: 80 },
    ]);
  });

  it('combines bank and card spend under the same category', () => {
    const txns = [
      makeTransaction({ amount: 100, type: 'debit', transactionSubType: 'purchase', date: '2025-02-01', sourceType: SourceType.Bank, category: makeCategory('dining') }),
      makeTransaction({ amount: 60, type: 'debit', transactionSubType: 'purchase', date: '2025-02-02', sourceType: SourceType.CreditCard, category: makeCategory('dining') }),
    ];
    expect(computeSpendByCategory(txns, period)).toEqual([{ category: 'dining', amount: 160 }]);
  });
});

// ─── Stock metrics (point-in-time snapshots) ────────────────────────────────

const D = (s: string) => {
  const [year, month, day] = s.split('-').map(Number);
  return new Date(year, month - 1, day);
};

function makeStmt(overrides: Partial<CreditCardStatement>): CreditCardStatement {
  return {
    id: 'stmt-1',
    fileName: 'cc.pdf',
    parseDate: D('2026-04-02'),
    cardLastFour: '1234',
    cardIssuer: 'Visa',
    statementPeriod: { start: D('2026-03-01'), end: D('2026-03-31') },
    statementDate: D('2026-04-01'),
    paymentDueDate: D('2026-04-21'),
    totalDue: 10000,
    minimumDue: 500,
    creditLimit: 50000,
    availableCredit: 40000,
    previousBalance: 9000,
    paymentsReceived: 0,
    purchasesAndCharges: 10000,
    isPaid: false,
    ...overrides,
  };
}

function makeBankSummary(overrides: Partial<BankStatementSummary>): BankStatementSummary {
  return {
    id: 'bank-1',
    accountNumber: null,
    bankName: null,
    statementDate: '2026-01-31',
    openingBalance: 0,
    closingBalance: 1000,
    statementPeriodStart: null,
    statementPeriodEnd: null,
    ...overrides,
  };
}

describe('mostRecentPerCard', () => {
  it.each([true, false])('rejects invalid snapshot dates even without statements (empty=%s)', empty => {
    const cards = empty ? [] : [makeStmt({})];
    const invalid = new Date(NaN);
    for (const read of [
      () => mostRecentPerCard(cards, invalid), () => outstandingByCard(cards, invalid),
      () => computeUtilization(cards, invalid), () => cardAmountCoverage(cards, outstandingOf, invalid),
      () => analyzeNetPosition([], cards, invalid),
    ]) expect(read).toThrow(/valid calculation date/);
  });
  it('keeps only the newest statement per card (issuer + last four)', () => {
    const stmts = [
      makeStmt({ id: 'mar', statementDate: D('2026-03-01') }),
      makeStmt({ id: 'apr', statementDate: D('2026-04-01') }), // freshest 1234
      makeStmt({ id: 'amex', cardLastFour: '5678', cardIssuer: 'Amex', statementDate: D('2026-04-01') }),
    ];
    const recent = mostRecentPerCard(stmts);
    expect(recent.map((s) => s.id).sort()).toEqual(['amex', 'apr']);
  });

  it('returns each card once even when issuers share a last four', () => {
    const stmts = [
      makeStmt({ id: 'visa', cardIssuer: 'Visa', cardLastFour: '1234' }),
      makeStmt({ id: 'mc', cardIssuer: 'Mastercard', cardLastFour: '1234' }),
    ];
    expect(mostRecentPerCard(stmts)).toHaveLength(2);
  });
});

describe('outstandingOf', () => {
  it('unpaid → full totalDue', () => {
    expect(outstandingOf(makeStmt({ isPaid: false, totalDue: 7500 }))).toBe(7500);
  });
  it('paid → 0 (the bug fix: paid cards no longer count as debt)', () => {
    expect(outstandingOf(makeStmt({ isPaid: true, totalDue: 7500 }))).toBe(0);
  });
});

describe('computeUtilization', () => {
  it('aggregate = Σ outstanding / Σ creditLimit across freshest per card', () => {
    const stmts = [
      makeStmt({ statementDate: D('2026-04-01'), totalDue: 10000, creditLimit: 50000 }),
      makeStmt({ id: 'b', cardLastFour: '5678', statementDate: D('2026-04-01'), totalDue: 5000, creditLimit: 50000 }),
    ];
    expect(computeUtilization(stmts, D('2026-04-15')).aggregate).toBeCloseTo(0.15);
  });

  it('a paid card contributes 0 outstanding but keeps its limit in the denominator', () => {
    const stmts = [
      makeStmt({ statementDate: D('2026-04-01'), totalDue: 10000, creditLimit: 50000 }),
      makeStmt({ id: 'b', cardLastFour: '5678', statementDate: D('2026-04-01'), totalDue: 5000, creditLimit: 50000, isPaid: true }),
    ];
    // 10000 / 100000 = 0.1 — paid card's 5000 does not count, its 50000 limit does.
    expect(computeUtilization(stmts, D('2026-04-15')).aggregate).toBeCloseTo(0.1);
  });

  it('no statements → unavailable ratio', () => {
    expect(computeUtilization([], D('2026-04-01')).aggregate).toBeNull();
  });
});

describe('recorded bank balance in Net Position', () => {
  it('uses today’s closing balance immediately and excludes tomorrow without changing recorded amounts', () => {
    const summaries = [
      makeBankSummary({ id: 'older', closingBalanceDate: '2026-03-04', closingBalance: 1000 }),
      makeBankSummary({ id: 'today', closingBalanceDate: '2026-03-05', closingBalance: 5000 }),
      makeBankSummary({ id: 'future', closingBalanceDate: '2026-03-06', closingBalance: 9000 }),
    ];
    const before = structuredClone(summaries);
    const card = makeStmt({ statementDate: D('2026-03-04'), totalDue: 1200 });
    expect(analyzeNetPosition(summaries, [card], new Date(2026, 2, 5, 12))).toMatchObject({
      bankBalance: 5000, value: 3800, bankReferenceDate: D('2026-03-05'), bankDateBasis: 'closing_balance',
    });
    expect(summaries).toEqual(before);
  });
  it('uses an older known balance with an explicit warning when the latest balance is unknown', () => {
    const summaries = [makeBankSummary({ id: 'older', statementDate: '2026-03-01', closingBalance: 5000 }),
      makeBankSummary({ id: 'newer', statementDate: '2026-03-05', closingBalance: null })];
    const result = analyzeNetPosition(summaries, [], D('2026-03-06'));
    expect(result).toMatchObject({ bankBalance: 5000, value: 5000, incomplete: true });
    expect(result.amountWarnings).toContain('Using an older known bank closing balance; a newer or undated summary has no closing balance.');
  });
  it('retains best-effort net position while disclosing omitted unknown card debt', () => {
    const bank = makeBankSummary({ statementDate: '2026-04-01', closingBalance: 5000 });
    const cards = [makeStmt({ id: 'known', statementDate: D('2026-04-01'), totalDue: 1200 }),
      makeStmt({ id: 'unknown', cardLastFour: '5678', statementDate: D('2026-04-01'), totalDue: null })];
    const result = analyzeNetPosition([bank], cards, D('2026-04-02'));
    expect(result).toMatchObject({ value: 3800, ccUnpaidOutstanding: 1200, incomplete: true,
      ccAmountCoverage: { value: 1200, knownCount: 1, totalCount: 2 } });
    expect(result.amountWarnings.some(warning => warning.includes('5678'))).toBe(true);
    const allUnknown = analyzeNetPosition([bank], [cards[1]], D('2026-04-02'));
    expect(allUnknown).toMatchObject({ value: 5000, incomplete: true, ccAmountCoverage: { value: null } });
    expect(allUnknown.amountWarnings).toContain('Card debt not included — amounts due unavailable.');
  });
  it('selects the period end when the generation date falls after the cutoff', () => {
    const summary = makeBankSummary({ statementDate: '2025-12-05', statementPeriodEnd: '2025-11-30', closingBalance: 1000 });
    const result = analyzeNetPosition([summary], [], new Date(2025, 11, 2));
    expect(result.bankBalance).toBe(1000);
    expect(result.bankReferenceDate).toEqual(D('2025-11-30'));
    expect(result.bankDateBasis).toBe('period_end');
  });
  it('selects the latest valid statement on or before a historical cutoff without changing records', () => {
    const summaries = [
      makeBankSummary({ id: 'later', statementDate: '2026-03-07', closingBalance: 9000 }),
      makeBankSummary({ id: 'older', statementDate: '2026-02-28', closingBalance: 1000 }),
      makeBankSummary({ id: 'invalid', statementDate: 'not-a-date', closingBalance: 8000 }),
      makeBankSummary({ id: 'impossible', statementDate: '2026-02-30', closingBalance: 7000 }),
      makeBankSummary({ id: 'selected', statementDate: '2026-03-03', closingBalanceDate: '2026-03-03', closingBalance: 2000 }),
    ];
    const before = structuredClone(summaries);
    const cutoff = new Date(2026, 2, 5, 23, 59, 59, 999);
    expect(analyzeNetPosition(summaries, [], cutoff).bankBalance).toBe(2000);
    expect(summaries).toEqual(before);
  });

  it('accepts a statement exactly at the cutoff', () => {
    const cutoff = D('2026-03-05');
    const summary = makeBankSummary({ statementDate: '2026-03-05', closingBalance: 2000 });
    expect(analyzeNetPosition([summary], [], cutoff).bankBalance).toBe(2000);
  });

  it('uses the existing parser for non-ISO statement dates rather than native month/day guessing', () => {
    const summary = makeBankSummary({ statementDate: '13/03/2026', closingBalance: 2000 });
    expect(analyzeNetPosition([summary], [], new Date(2026, 2, 14)).bankBalance).toBe(2000);
  });

  it('returns no balance when all statements are invalid or later than the cutoff', () => {
    const summaries = [
      makeBankSummary({ statementDate: '2026-03-07', closingBalance: 9000 }),
      makeBankSummary({ statementDate: 'invalid', closingBalance: 8000 }),
    ];
    const cutoff = new Date(2026, 2, 5);
    expect(analyzeNetPosition(summaries, [], cutoff).bankBalance).toBeUndefined();
    expect(analyzeNetPosition(summaries, [], cutoff)).toMatchObject({
      bankBalance: undefined, bankReferenceDate: undefined, value: undefined, hasBankData: false,
    });
  });

  it('keeps the recorded closing balance and date as the snapshot ages', () => {
    const summary = makeBankSummary({ statementDate: '2026-01-31', closingBalance: 1000 });
    expect(analyzeNetPosition([summary], [], D('2026-03-01'))).toMatchObject({
      bankBalance: 1000, bankReferenceDate: D('2026-01-31'),
    });
  });

  it('undefined when no bank summary exists', () => {
    expect(analyzeNetPosition([], [], D('2026-03-01')).bankBalance).toBeUndefined();
  });
});

// analyzeNetPosition returns the net-position number PLUS the data behind the widget's warnings
// (bank-balance date, card-statement date and their age/lag warnings).
// The widget reads these and never recomputes. Age warnings do not remove recorded debt.
describe('analyzeNetPosition', () => {
  it.each([44, 45, 46])('uses local calendar days for both warnings at %i days', days => {
    for (const anchor of [D('2026-01-01'), D('2026-03-01'), D('2026-10-01'), D('2026-12-01')]) {
      const later = new Date(anchor);
      later.setDate(later.getDate() + days);
      const bank = (date: Date) => makeBankSummary({ closingBalanceDate: calendarDateKey(date), closingBalance: 5000 });
      for (const hour of [0, 12, 23]) {
        later.setHours(hour, 59, 59);
        expect(analyzeNetPosition([bank(anchor)], [], later).bankStale).toBe(days > 45);
      }
      const card = makeStmt({ statementDate: anchor, totalDue: 100 });
      const result = analyzeNetPosition([bank(later)], [card], later);
      expect(result.value).toBe(4900);
      expect(result.dateWarnings.some(w => w.includes('over 45 days'))).toBe(days > 45);
    }
  });
  it('07G preserves the recorded balance and date while bank NCF accounts for later activity independently', () => {
    const bank = makeBankSummary({ closingBalance: 1000, closingBalanceDate: '2026-03-31' });
    const card = makeStmt({ statementDate: D('2026-04-01'), totalDue: 200 });
    const rows = [
      makeTransaction({ amount: 100, type: 'debit', transactionSubType: 'purchase', sourceType: SourceType.Bank, date: '2026-04-02' }),
      makeTransaction({ amount: 200, type: 'debit', transactionSubType: 'investment', category: makeCategory('investment'), sourceType: SourceType.Bank, date: '2026-04-03' }),
      makeTransaction({ amount: 50, type: 'debit', transactionSubType: 'debt', category: makeCategory('cc_bill_payment'), sourceType: SourceType.Bank, date: '2026-04-04' }),
      makeTransaction({ amount: 700, type: 'credit', transactionSubType: 'self_transfer', category: makeCategory('transfer'), sourceType: SourceType.Bank, date: '2026-04-05' }),
      makeTransaction({ amount: 300, type: 'debit', transactionSubType: 'purchase', sourceType: SourceType.CreditCard, date: '2026-04-06' }),
      makeTransaction({ amount: 50, type: 'credit', transactionSubType: 'debt', category: makeCategory('cc_bill_payment'), sourceType: SourceType.CreditCard, date: '2026-04-04' }),
    ];
    const before = structuredClone({ bank, card, rows });
    const result = analyzeNetPosition([bank], [card], D('2026-04-20'));
    expect(result).toMatchObject({ bankBalance: 1000, value: 800, ccUnpaidOutstanding: 200,
      bankReferenceDate: D('2026-03-31') });
    expect(computeFlowMetrics(rows, { start: D('2026-04-01'), end: D('2026-04-20') }, 'bank').ncf).toBe(-350);
    expect({ bank, card, rows }).toEqual(before);
  });
  it.each([false, true])('07F calculation and card-lag comparison use the selected closing date (reverse=%s)', reverse => {
    const summaries = [makeBankSummary({ id: 'november', statementDate: '2025-12-05', statementPeriodEnd: '2025-11-30', closingBalance: 1000 }),
      makeBankSummary({ id: 'october', statementDate: '2025-12-10', statementPeriodEnd: '2025-10-31', closingBalance: 800 })];
    const selected = reverse ? [...summaries].reverse() : summaries;
    const cutoff = new Date(2025, 11, 1);
    const card = makeStmt({ statementDate: new Date(2025, 10, 2), totalDue: 200 });
    expect(analyzeNetPosition(selected, [], cutoff).bankBalance).toBe(1000);
    const result = analyzeNetPosition(selected, [card], cutoff);
    expect(result.dateWarnings.some(warning => warning.includes('over 45 days'))).toBe(false);
    expect(result).toMatchObject({
      bankBalance: 1000, value: 800, bankReferenceDate: new Date(2025, 10, 30),
      bankDateBasis: 'period_end',
    });
  });
  it('retains an old recorded balance and compares the card date to the balance date', () => {
    const bank = [makeBankSummary({ statementDate: '2025-12-05', statementPeriodEnd: '2025-11-30', closingBalance: 5000 })];
    const cc = [makeStmt({ statementDate: D('2025-11-02'), totalDue: 1000 })];
    const result = analyzeNetPosition(bank, cc, D('2026-04-20'));
    expect(result).toMatchObject({ bankBalance: 5000, value: 4000, bankStale: true,
      bankReferenceDate: D('2025-11-30') });
    expect(result.dateWarnings.some(warning => warning.includes('over 45 days'))).toBe(false);
  });
  it('bank + contemporaneous unpaid card → net = bank − card without a stale warning', () => {
    const bank = [makeBankSummary({ statementDate: '2026-04-01', closingBalance: 5000 })];
    const cc = [makeStmt({ statementDate: D('2026-04-01'), totalDue: 1000 })];
    const a = analyzeNetPosition(bank, cc, D('2026-04-20'));
    expect(a.value).toBe(4000);
    expect(a.bankBalance).toBe(5000);
    expect(a.bankReferenceDate).toEqual(D('2026-04-01'));
    expect(a.hasBankData).toBe(true);
    expect(a.hasCCData).toBe(true);
    expect(a.ccUnpaidOutstanding).toBe(1000);
    expect(a.bankStale).toBe(false);
    expect(a.dateWarnings.some(message => message.includes('over 45 days'))).toBe(false);
  });

  it('bank only, no card → net = bank balance, card marked absent', () => {
    const bank = [makeBankSummary({ statementDate: '2026-04-01', closingBalance: 5000 })];
    const a = analyzeNetPosition(bank, [], D('2026-04-20'));
    expect(a.value).toBe(5000);
    expect(a.hasCCData).toBe(false);
    expect(a.ccUnpaidOutstanding).toBe(0);
  });

  it('no bank, card present → net undefined, bank marked absent', () => {
    const cc = [makeStmt({ statementDate: D('2026-04-01'), totalDue: 1000 })];
    const a = analyzeNetPosition([], cc, D('2026-04-20'));
    expect(a.value).toBeUndefined();
    expect(a.hasBankData).toBe(false);
    expect(a.hasCCData).toBe(true);
  });

  it('no bank and no card → net undefined, both absent', () => {
    const a = analyzeNetPosition([], [], D('2026-04-20'));
    expect(a.value).toBeUndefined();
    expect(a.hasBankData).toBe(false);
    expect(a.hasCCData).toBe(false);
  });

  it('card statement lags the bank balance by > 45d → recorded debt retained, warns without excluding debt', () => {
    const bank = [makeBankSummary({ statementDate: '2026-04-01', closingBalance: 5000 })];
    const cc = [makeStmt({ statementDate: D('2026-01-01'), totalDue: 1000 })]; // 90d behind bank
    const a = analyzeNetPosition(bank, cc, D('2026-04-20'));
    expect(a.dateWarnings.some(message => message.includes('over 45 days'))).toBe(true);
    expect(a.ccUnpaidOutstanding).toBe(1000);
    expect(a.value).toBe(4000);
  });

  it.each([false, true])('retains older cards alongside fresh cards without summing bank accounts or repeated statements (reverse=%s)', reverse => {
    const banks = [makeBankSummary({ id: 'a', accountNumber: '1111', closingBalanceDate: '2026-03-31', closingBalance: 5000 }),
      makeBankSummary({ id: 'b', accountNumber: '2222', closingBalanceDate: '2026-03-30', closingBalance: 9000 })];
    const cards = [makeStmt({ id: 'old-month', statementDate: D('2025-12-01'), totalDue: 7000 }),
      makeStmt({ id: 'selected-old', statementDate: D('2026-01-01'), totalDue: 1000 }),
      makeStmt({ id: 'fresh', cardLastFour: '5678', statementDate: D('2026-04-01'), totalDue: 2000 }),
      makeStmt({ id: 'paid', cardLastFour: '9012', statementDate: D('2026-01-01'), totalDue: 3000, isPaid: true }),
      makeStmt({ id: 'unknown', cardLastFour: '3456', statementDate: D('2026-02-01'), totalDue: null }),
      makeStmt({ id: 'after-cutoff', cardLastFour: '5678', statementDate: D('2026-05-01'), totalDue: 8000 })];
    const result = analyzeNetPosition(reverse ? [...banks].reverse() : banks, reverse ? [...cards].reverse() : cards, D('2026-04-20'));
    expect(result).toMatchObject({ bankBalance: 5000, value: 2000, ccUnpaidOutstanding: 3000, incomplete: true });
    expect(result.cardOutstanding).toHaveLength(4);
    expect(result.cardOutstanding.find(card => card.cardLastFour === '1234')).toMatchObject({ outstanding: 1000, statementDate: D('2026-01-01') });
    expect(result.cardOutstanding.find(card => card.cardLastFour === '9012')?.outstanding).toBe(0);
    expect(result.dateWarnings.some(warning => warning.includes('1234') && warning.includes('retained'))).toBe(true);
    expect(result.dateWarnings.some(warning => warning.includes('5678') && warning.includes('retained'))).toBe(false);
    expect(result.bankLabel).toContain('1111');
  });

  it('bank effective date > 45d old → bankStale flagged, net still shown', () => {
    const bank = [makeBankSummary({ statementDate: '2025-01-01', closingBalance: 5000 })];
    const a = analyzeNetPosition(bank, [], D('2026-04-20'));
    expect(a.bankStale).toBe(true);
    expect(a.bankReferenceDate).toEqual(D('2025-01-01'));
    expect(a.value).toBe(5000); // stale balance is still shown, only warned
  });

  it('a paid card owes nothing → nothing to count', () => {
    const bank = [makeBankSummary({ statementDate: '2026-04-01', closingBalance: 5000 })];
    const cc = [makeStmt({ statementDate: D('2026-04-01'), totalDue: 1000, isPaid: true })];
    const a = analyzeNetPosition(bank, cc, D('2026-04-20'));
    expect(a.ccUnpaidOutstanding).toBe(0);
    expect(a.value).toBe(5000);
  });
});

describe('outstandingByCard', () => {
  it('returns the freshest statement per card with isPaid-aware outstanding, ungated', () => {
    const stmts = [
      makeStmt({ id: 'old', statementDate: D('2026-03-01'), totalDue: 3000 }),
      makeStmt({ id: 'new', statementDate: D('2026-04-01'), totalDue: 10000 }), // freshest Visa 1234
      makeStmt({ id: 'amex', cardIssuer: 'Amex', cardLastFour: '5678', statementDate: D('2026-04-01'), totalDue: 5000 }),
    ];
    const rows = outstandingByCard(stmts);
    expect(rows).toHaveLength(2);
    const visa = rows.find((r) => r.cardLastFour === '1234')!;
    expect(visa.outstanding).toBe(10000);
    expect(visa.statementDate).toEqual(D('2026-04-01'));
  });

  it('a paid card shows 0 outstanding', () => {
    const stmts = [makeStmt({ statementDate: D('2026-04-01'), totalDue: 7500, isPaid: true })];
    expect(outstandingByCard(stmts)[0].outstanding).toBe(0);
  });

  it('empty → []', () => {
    expect(outstandingByCard([])).toEqual([]);
  });
});
