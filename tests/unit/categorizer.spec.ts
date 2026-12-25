import { describe, it, expect } from 'vitest';

import { categorizeTransaction } from '@/lib/categorizer';
import { buildCategorizationPrompt } from '@/lib/categorization/prompts';
import { TransactionType } from '@/models/TransactionType';
import { SourceType } from '@/models/SourceType';

describe('categorizeTransaction keyword fallback (constrained by subtype — spec §3.2)', () => {
  it('matches a dining keyword within the purchase subtype', () => {
    // 'starbucks'/'coffee' are dining keywords; no earlier purchase category matches.
    expect(categorizeTransaction('STARBUCKS COFFEE', 'purchase', TransactionType.Debit, SourceType.Bank)).toBe('dining');
  });

  it('first-match-wins by registration order (food → groceries, not dining)', () => {
    // 'food' is a groceries keyword; groceries is registered before dining.
    expect(categorizeTransaction('SWIGGY FOOD ORDER', 'purchase', TransactionType.Debit, SourceType.Bank)).toBe('groceries');
  });

  it('matches the income category within the income subtype', () => {
    expect(categorizeTransaction('SALARY CREDIT PAYROLL', 'income', TransactionType.Credit, SourceType.Bank)).toBe('income');
  });

  it('falls back to "other" when it is valid for the subtype and nothing matches', () => {
    expect(categorizeTransaction('???', 'purchase', TransactionType.Debit, SourceType.Bank)).toBe('other');
  });

  it('falls back to the first valid category when "other" is not valid for the subtype', () => {
    // charge → [fees, taxes]; 'other' is not valid here, so default to the first.
    expect(categorizeTransaction('???', 'charge', TransactionType.Debit, SourceType.Bank)).toBe('fees');
  });

  it('throws when no subtype is given (every Transaction must carry one)', () => {
    // A subtype is required. The no-subtype branch that used to scan the full
    // DEFAULT_CATEGORIES list is gone — it only ever returned arbitrary, often-wrong
    // categories on an input production never produces. Reaching here without a
    // subtype is a bug, so fail loudly.
    expect(() => categorizeTransaction('???', undefined, TransactionType.Debit, SourceType.Bank)).toThrow(/transactionSubType/);
    expect(() => categorizeTransaction('grocery purchase', undefined, TransactionType.Debit, SourceType.Bank)).toThrow(/transactionSubType/);
  });

  it('uses case-insensitive keyword matching', () => {
    expect(categorizeTransaction('GROCERY STORE', 'purchase', TransactionType.Debit, SourceType.Bank)).toBe('groceries');
  });
});

describe('Investment keyword fallback', () => {
  it('recognizes explicit dividend receipts without treating capital proceeds as dividends', () => {
    expect(categorizeTransaction('DIVIDEND RECEIVED', 'investment', TransactionType.Credit, SourceType.Bank)).toBe('dividends');
    expect(categorizeTransaction('MUTUAL FUND REDEMPTION', 'investment', TransactionType.Credit, SourceType.Bank)).toBe('investment');
    expect(categorizeTransaction('LOAN REPAYMENT RECEIVED', 'investment', TransactionType.Credit, SourceType.Bank)).toBe('loans');
    expect(categorizeTransaction('LOAN ADVANCE', 'investment', TransactionType.Debit, SourceType.Bank)).toBe('loans');
    expect(categorizeTransaction('DIVIDEND', 'investment', TransactionType.Debit, SourceType.Bank)).not.toBe('dividends');
    expect(categorizeTransaction('???', 'investment', TransactionType.Credit, SourceType.Bank)).toBe('investment');
  });
});

it.each(['MC DONALDSBENGALURU', 'MC LOCAL SERVICES', 'UPI/AMZN', 'NEFT ABC BANK', 'IMPS SWIGGY',
  'SBUX', 'NETFLIX*123456789', 'UPI', 'Independent Café'])(
  'keeps the statement description %s without inventing a merchant', description => {
    const prompt = buildCategorizationPrompt([{ id: '1', description, amount: 1, type: 'debit', merchant:' ' }]);
    expect(prompt).toContain(JSON.stringify({id:'1', description, amount:1, direction:'debit'}));
    expect(prompt).not.toContain('"merchant":');
  });
