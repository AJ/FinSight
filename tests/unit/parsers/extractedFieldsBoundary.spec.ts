import { describe, expect, it } from 'vitest';
import { checkExtractedTransactionFields } from '@/lib/validation/extractedTransactionFields';
import { validateTransactions } from '@/lib/verification/validationEngine';
import { mergeOutputs } from '@/lib/verification/mergeEngine';
import { mergeChunkTransactions } from '@/lib/parsers/transactionChunking';
import { reviewSessionRepository } from '@/lib/review/reviewSessionRepository';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { Transaction } from '@/models/Transaction';
import { SourceType } from '@/models/SourceType';
import type { ExtractedTransaction } from '@/types/extractedTransaction';

const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const row = (fields: Record<string, unknown> = {}) => ({
  date: '2025-09-02', description: '  Merchant name\nReference #123  ', amount: 100, type: 'debit', ...fields,
});
// Deliberately bypass static DTO types to exercise the untrusted runtime boundary.
const untrusted = (value: unknown) => value as ExtractedTransaction;

describe('PDF transaction details', () => {
  it.each([1250.25, 0, -124.5, null, undefined])('keeps bank balance %s through Review, save and reload', async balance => {
    const input = row(balance === undefined ? {} : { balance });
    const checked = validateTransactions({ transactions: [input] });
    expect(checked.valid).toBe(true);
    const merged = mergeOutputs('bank', null, checked.data, null, []);
    const bank = Transaction.fromExtracted(merged.transactions[0], INR, SourceType.Bank);
    const card = Transaction.fromExtracted(merged.transactions[0], INR, SourceType.CreditCard);
    expect(card.balance).toBeUndefined();
    const store = useTransactionStore;
    try {
      reviewSessionRepository.save({ transactions: [bank], currency: INR, format: 'pdf',
        statementType: 'bank', fileName: 'bank.pdf', parseDate: new Date(), warnings: [] });
      const reviewed = reviewSessionRepository.load()!.transactions[0];
      expect(reviewed.balance).toBe(balance ?? undefined);
      store.getState().addTransactions([reviewed.cloneWith({ category: 'groceries', reviewReasons: [] })]);
      await store.persist.rehydrate();
      const saved = store.getState().transactions.find(t => t.id === bank.id)!;
      expect(saved.balance).toBe(balance ?? undefined);
      expect(saved.amount).toBe(100);
      expect(store.getState().bankSummaries).toEqual([]);
    } finally {
      reviewSessionRepository.clear();
      store.getState().clearAll();
    }
  });

  it.each(['localCurrency', 'originalCurrency', 'isInternationalTransaction'])('rejects malformed %s before conversion', key => {
    for (const value of [[], ['USD'], { toString: 'USD' }, 1, ...(key === 'isInternationalTransaction' ? ['false', 'true'] : [true])]) {
      const bad = row({ [key]: value });
      const checked = validateTransactions({ transactions: [bad, row()] });
      expect(checked.valid).toBe(false);
      expect(checked.errors[0]).toContain(key);
      expect(checked.data?.transactions).toEqual([row()]);
      expect(() => mergeOutputs('credit_card', null, { transactions: [untrusted(bad)] }, null, [])).toThrow(key);
      expect(() => Transaction.fromExtracted(untrusted(bad), INR, SourceType.CreditCard)).toThrow(key);
    }
  });

  it.each([false, true])('accepts genuine international flag %s and nullable currency fields', international => {
    const checked = validateTransactions({ transactions: [row({ localCurrency: null,
      isInternationalTransaction: international, originalCurrency: international ? ' usd ' : null,
      originalAmount: international ? 1.2 : null })] });
    expect(checked.valid).toBe(true);
    const saved = Transaction.fromExtracted(checked.data!.transactions[0], INR, SourceType.CreditCard);
    expect(saved.localCurrency).toEqual(INR);
    expect(saved.originalCurrency?.code).toBe(international ? 'USD' : undefined);
    expect(saved.isInternational).toBe(international);
  });

  it.each([95, 1.01, -0.1, NaN, Infinity, '0.95', '95%', true, [1], {}])('discards invalid confidence %s without losing the row', confidence => {
    const raw = row({ confidence, sourceLine: 10, amount: 900 });
    const checked = validateTransactions({ transactions: [raw] });
    expect(checked.valid).toBe(true);
    expect(checked.warnings).toEqual([expect.stringContaining('confidence')]);
    expect(checked.data!.transactions[0].confidence).toBeUndefined();
    expect(checked.datedTransactions[0].transaction).toBe(checked.data!.transactions[0]);
    expect(Transaction.fromExtracted(untrusted(raw), INR, SourceType.Bank).llmConfidence).toBeUndefined();
    expect(raw).toMatchObject({ confidence });
    const good = untrusted(row({ sourceLine: 10, confidence: 0.95 }));
    for (const pair of [[...checked.data!.transactions, good], [good, ...checked.data!.transactions]]) {
      expect(mergeChunkTransactions(pair, 'numbered').transactions).toEqual([good]);
    }
  });

  it.each([0, 0.45, 1, undefined, null])('keeps valid or missing confidence %s without warnings', confidence => {
    const checked = validateTransactions({ transactions: [row({ confidence })] });
    expect(checked.valid).toBe(true);
    expect(checked.warnings).toEqual([]);
    expect(Transaction.fromExtracted(checked.data!.transactions[0], INR, SourceType.Bank).llmConfidence)
      .toBe(confidence ?? undefined);
  });
});

describe('A-05 required extraction fields', () => {
  it('continues excluding recognized balance rows without guessing their direction', () => {
    const checked = validateTransactions({ transactions: [row({ description: 'Opening Balance', type: null }), row()] });
    expect(checked.valid).toBe(true);
    expect(checked.warnings).toHaveLength(1);
    expect(checked.data?.transactions).toHaveLength(1);
    expect(checked.data?.transactions[0].description).toBe(row().description);
  });

  it.each([undefined, null, '', ' ', 'unknown', 'income', 'expense', 'transfer', 'cr', 'dr',
    1, true, ['credit'], { toString: 'credit' }])('rejects direction %s at every boundary', type => {
    const input = row({ type });
    expect(checkExtractedTransactionFields(input).ok).toBe(false);
    const validation = validateTransactions({ transactions: [input] });
    expect(validation.valid).toBe(false);
    expect(validation.errors).toContain('Transaction[0]: type must be "debit" or "credit"');
    expect(validation.data?.transactions).toEqual([]);
    expect(validation.datedTransactions).toEqual([]);
    expect(() => Transaction.fromExtracted(untrusted(input), INR, SourceType.Bank)).toThrow('type must be');
    expect(() => mergeOutputs('bank', null, { transactions: [untrusted(input)] }, null, [])).toThrow('type must be');
  });

  it.each([undefined, null, '', ' \n\t ', 1, true, [], {}])('rejects description %s before text processing', description => {
    const input = row({ description });
    const checked = validateTransactions({ transactions: [input] });
    expect(checked.valid).toBe(false);
    expect(checked.errors).toContain('Transaction[0]: description must be a nonblank string');
    expect(checked.data?.transactions).toEqual([]);
    expect(() => Transaction.fromExtracted(untrusted(input), INR, SourceType.CreditCard)).toThrow('description must be');
    // Two same-date/amount rows exercise the boundary before deduplication's string comparisons.
    expect(() => mergeOutputs('bank', null, { transactions: [untrusted(row()), untrusted(input)] }, null, []))
      .toThrow('description must be');
  });

  it.each([['credit', 'credit'], [' CREDIT ', 'credit'], ['\tCredit\n', 'credit'],
    ['debit', 'debit'], [' DEBIT ', 'debit']] as const)('normalizes %s consistently without changing narration', (type, expected) => {
    const input = row({ type, merchant: null });
    const checked = validateTransactions({ transactions: [input] });
    expect(checked.valid).toBe(true);
    const accepted = checked.data!.transactions[0];
    expect(accepted.type).toBe(expected);
    expect(input.type).toBe(type); // Normalization must not mutate raw model evidence.
    expect(accepted.description).toBe(input.description);
    const merged = mergeOutputs('bank', null, { transactions: [untrusted(input)] }, null, []);
    expect(merged.transactions[0].type).toBe(expected);
    expect(merged.derived).toMatchObject({ totalDebit: expected === 'debit' ? 100 : 0,
      totalCredit: expected === 'credit' ? 100 : 0, transactionCount: 1 });
    for (const candidate of [accepted, untrusted(input)]) {
      const tx = Transaction.fromExtracted(candidate, INR, SourceType.Bank);
      expect(tx.type).toBe(expected);
      expect(tx.description).toBe(input.description);
      expect(tx.originalText).toBe(input.description);
      expect(tx.merchant).toBeUndefined();
    }
  });

  it('returns both field errors and keeps valid siblings separate from rejected rows', () => {
    const valid = row({ type: ' credit ' });
    const checked = validateTransactions({ transactions: [row({ type: null, description: null }), valid] });
    expect(checked.valid).toBe(false);
    expect(checked.errors).toHaveLength(2);
    expect(checked.data?.transactions.map(tx => [tx.description, tx.type])).toEqual([[valid.description, 'credit']]);
    expect(checked.datedTransactions).toHaveLength(1);
    expect(checked.datedTransactions[0].transaction).toBe(checked.data!.transactions[0]);
    expect(checked.datedTransactions[0].date.getDate()).toBe(2);
  });
});
