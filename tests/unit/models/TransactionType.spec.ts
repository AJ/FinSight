import { describe, it, expect, vi } from 'vitest';
import {
  TransactionType,
  normalizeTransactionType,
} from '@/models/TransactionType';

describe('normalizeTransactionType', () => {
  it('keeps legacy aliases enabled by default but excludes them for extraction', () => {
    expect(normalizeTransactionType('income')).toBe(TransactionType.Credit);
    expect(normalizeTransactionType('expense')).toBe(TransactionType.Debit);
    expect(normalizeTransactionType('income', { allowLegacyAliases: false })).toBeNull();
    expect(normalizeTransactionType('expense', { allowLegacyAliases: false })).toBeNull();
    expect(normalizeTransactionType(' CREDIT ', { allowLegacyAliases: false })).toBe(TransactionType.Credit);
    expect(normalizeTransactionType('\tDEBIT\n', { allowLegacyAliases: false })).toBe(TransactionType.Debit);
  });
  it('rejects arrays and objects without invoking their string coercion', () => {
    const toString = vi.fn(() => 'credit');
    expect(normalizeTransactionType(['credit'])).toBeNull();
    expect(normalizeTransactionType({ toString })).toBeNull();
    expect(toString).not.toHaveBeenCalled();
  });
  it('returns Credit for "credit"', () => {
    expect(normalizeTransactionType('credit')).toBe(TransactionType.Credit);
  });

  it('returns Credit for "income" (legacy alias)', () => {
    expect(normalizeTransactionType('income')).toBe(TransactionType.Credit);
  });

  it('returns Debit for "debit"', () => {
    expect(normalizeTransactionType('debit')).toBe(TransactionType.Debit);
  });

  it('returns Debit for "expense" (legacy alias)', () => {
    expect(normalizeTransactionType('expense')).toBe(TransactionType.Debit);
  });

  it('is case-insensitive', () => {
    expect(normalizeTransactionType('CREDIT')).toBe(TransactionType.Credit);
    expect(normalizeTransactionType('Income')).toBe(TransactionType.Credit);
    expect(normalizeTransactionType('DEBIT')).toBe(TransactionType.Debit);
    expect(normalizeTransactionType('Expense')).toBe(TransactionType.Debit);
  });

  it('trims whitespace', () => {
    expect(normalizeTransactionType(' credit ')).toBe(TransactionType.Credit);
    expect(normalizeTransactionType('\tdebit\n')).toBe(TransactionType.Debit);
  });

  it('returns null for null', () => {
    expect(normalizeTransactionType(null)).toBeNull();
  });

  it('returns null for undefined', () => {
    expect(normalizeTransactionType(undefined)).toBeNull();
  });

  it.each([false, true])('rejects an invalid string with sensitive logging set to %s', (sensitive) => {
    vi.stubEnv('DEBUG_LOGGING', 'false');
    vi.stubEnv('SENSITIVE_DEBUG_LOGGING', String(sensitive));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(normalizeTransactionType('invalid')).toBeNull();
      if (sensitive) {
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          '[models/TransactionType.ts:normalizeTransactionType]',
          '[TransactionType] Invalid type: "invalid"',
        );
      } else {
        expect(warn).not.toHaveBeenCalled();
      }
    } finally {
      warn.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('returns null for number input', () => {
    expect(normalizeTransactionType(123)).toBeNull();
  });

  it('returns null for object input', () => {
    expect(normalizeTransactionType({})).toBeNull();
  });

  it('returns null for empty string', () => {
    expect(normalizeTransactionType('')).toBeNull();
  });

  it('returns null for boolean input', () => {
    expect(normalizeTransactionType(true)).toBeNull();
    expect(normalizeTransactionType(false)).toBeNull();
  });
});

describe('TransactionType enum', () => {
  it('has Credit with value "credit"', () => {
    expect(TransactionType.Credit).toBe('credit');
  });

  it('has Debit with value "debit"', () => {
    expect(TransactionType.Debit).toBe('debit');
  });
});
