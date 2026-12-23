import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { summaryDateErrors, validateBankSummary, validateCCSummary } from '@/lib/verification/validationEngine';
import { readStatementDate } from '@/lib/statements/statementDates';

const today = new Date(2026, 9, 22, 0, 1);
const fields = ['statementDate', 'statementPeriodStart', 'statementPeriodEnd', 'closingBalanceDate'] as const;
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(today); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('summary import date policy', () => {
  it.each(fields)('allows yesterday and the whole of today for %s but rejects tomorrow and 2099', field => {
    for (const value of ['2026-10-21', '2026-10-22', new Date(2026, 9, 22, 23, 59, 59, 999).toISOString()]) {
      expect(summaryDateErrors({ [field]: value })).toEqual([]);
    }
    for (const value of ['2026-10-23', '2099-01-01', new Date(2026, 9, 23).toISOString()]) {
      const errors = summaryDateErrors({ [field]: value });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(field);
      expect(errors[0]).toContain(value);
      expect(errors[0]).toContain('cannot be after today (22 Oct 2026)');
    }
  });

  it('allows future due dates while still rejecting malformed ones', () => {
    expect(validateCCSummary({ paymentDueDate: '2099-01-01' }).valid).toBe(true);
    expect(validateCCSummary({ paymentDueDate: '2099-02-30' }).valid).toBe(false);
  });

  it('uses the same policy for bank and card extraction, including a start without an end', () => {
    for (const validate of [validateCCSummary, validateBankSummary]) {
      for (const field of ['statementDate', 'statementPeriodStart', 'statementPeriodEnd']) {
        expect(validate({ [field]: '2099-01-01' }).valid).toBe(false);
      }
      expect(validate({ statementDate: '2026-10-22' }).valid).toBe(true);
    }
    expect(validateBankSummary({ closingBalanceDate: '2099-01-01' }).valid).toBe(false);
  });

  it('keeps absence unknown and does not mutate invalid supplied data', () => {
    expect(summaryDateErrors({ statementDate: null, statementPeriodEnd: undefined })).toEqual([]);
    const supplied = { statementDate: '2099-01-01', statementPeriodEnd: null };
    const result = validateCCSummary(supplied);
    expect(result).toMatchObject({
      valid: false, data: null,
      errors: ['Statement date (summary.statementDate) "2099-01-01" cannot be after today (22 Oct 2026).'],
    });
    expect(supplied).toEqual({ statementDate: '2099-01-01', statementPeriodEnd: null });
  });

  it('preserves format/calendar and period-order checks', () => {
    expect(summaryDateErrors({ statementDate: '2024-02-29' })).toEqual([]);
    for (const value of ['2025-02-29', '2026-02-30', 'not a date', '', 123, new Date()]) {
      expect(summaryDateErrors({ statementDate: value })[0]).toContain('is invalid');
    }
    expect(summaryDateErrors({ statementPeriodStart: '2026-10-22', statementPeriodEnd: '2026-10-21' }))
      .toContain('summary.statementPeriodEnd must be >= statementPeriodStart');
    expect(summaryDateErrors({ statementDate: '21/10/2026' })).toEqual([]);
  });

  it.each([330, -420])('compares timestamp instants in local calendar days with offset %i minutes', offset => {
    function timestamp(date: Date) {
      const shifted = new Date(date.getTime() + offset * 60_000).toISOString().replace('Z', '');
      const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0');
      const minutes = String(Math.abs(offset) % 60).padStart(2, '0');
      return `${shifted}${offset >= 0 ? '+' : '-'}${hours}:${minutes}`;
    }
    expect(summaryDateErrors({ statementDate: timestamp(new Date(2026, 9, 22, 23, 59)) })).toEqual([]);
    expect(summaryDateErrors({ statementDate: timestamp(new Date(2026, 9, 23, 0, 0)) })[0]).toContain('cannot be after today');
  });

  it('captures today once even if the clock advances while fields are read', () => {
    const supplied = { get statementDate() { vi.setSystemTime(new Date(2026, 9, 23)); return '2026-10-23'; } };
    expect(summaryDateErrors(supplied)[0]).toContain('cannot be after today (22 Oct 2026)');
  });

  it('supports an explicit cutoff without mutating it, and rejects an invalid cutoff', () => {
    const anchor = new Date(2024, 1, 29, 1);
    const before = anchor.getTime();
    expect(validateCCSummary({ statementDate: '2024-02-29' }, anchor).valid).toBe(true);
    expect(validateBankSummary({ closingBalanceDate: '2024-03-01' }, anchor).valid).toBe(false);
    expect(anchor.getTime()).toBe(before);
    expect(summaryDateErrors({ statementDate: '2024-01-01' }, new Date(NaN))[0]).toContain('current date is invalid');
  });

  it('does not impose import eligibility on the general statement-date reader', () => {
    expect(readStatementDate('2099-01-01')?.getFullYear()).toBe(2099);
  });
});
