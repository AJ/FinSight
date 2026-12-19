import { describe, it, expect } from 'vitest';
import { readStatementDate, statementDateEvidence, bankBalanceDateEvidence,
  selectLatestStatement, selectBankBalance } from '@/lib/statements/statementDates';
import type { BankStatementSummary } from '@/models/BankStatementSummary';

const D = (iso: string) => {
  const [year, month, day] = iso.split('-').map(Number);
  return new Date(year, month - 1, day);
};

const bank = (overrides: Partial<BankStatementSummary> = {}): BankStatementSummary => ({
  id: 'bank', bankName: null, accountNumber: null, statementDate: null,
  statementPeriodStart: null, statementPeriodEnd: null, openingBalance: 0,
  closingBalance: 1000, ...overrides,
});

describe('financial date evidence, independent of upload time', () => {
  it.each(['0', '1', '33', '2024'])('does not turn incomplete numeric value %s into statement evidence', value => {
    expect(readStatementDate(value)).toBeNull();
    expect(statementDateEvidence({ statementDate: value })).toEqual({ date: null, basis: null });
  });
  it('retains an explicit timestamp without an offset as local time', () => {
    expect(readStatementDate('2025-11-02T12:30:00')).toEqual(new Date(2025, 10, 2, 12, 30));
  });
  it('keeps a date-only value at local midnight on its stated calendar day', () => {
    expect(readStatementDate('2025-11-30')).toEqual(new Date(2025, 10, 30));
  });
  it.each([null, undefined, '', 'not-a-date', '2026-02-30', '2026-02-30T12:00:00Z', ' 2026-02-30T12:00:00Z ', new Date(NaN)])(
    'does not turn missing or impossible date %s into a usable date', value => {
      expect(readStatementDate(value)).toBeNull();
    });
  it('preserves the instant and offset of an extracted timestamp', () => {
    expect(readStatementDate('2025-11-02T00:00:00+05:30')?.toISOString()).toBe('2025-11-01T18:30:00.000Z');
  });
  it('uses the real generation date, then explicit period end, then latest transaction', () => {
    const facts = { statementDate: '2025-12-02', statementPeriodEnd: '2025-12-01', lastTransactionDate: '2025-11-29' };
    expect(statementDateEvidence(facts)).toEqual({ date: D('2025-12-02'), basis: 'statement_date' });
    expect(statementDateEvidence({ ...facts, statementDate: null })).toEqual({ date: D('2025-12-01'), basis: 'period_end' });
    expect(statementDateEvidence({ ...facts, statementDate: null, statementPeriodEnd: null })).toEqual({
      date: D('2025-11-29'), basis: 'last_transaction',
    });
    expect(facts.statementDate).toBe('2025-12-02');
  });
  it('does not mistake bank generation date for the closing-balance date', () => {
    const summary = bank({ statementDate: '2025-12-05', statementPeriodEnd: '2025-11-30', closingBalanceDate: '2025-11-28' });
    expect(bankBalanceDateEvidence(summary)).toEqual({ date: D('2025-11-28'), basis: 'closing_balance' });
    expect(bankBalanceDateEvidence({ ...summary, closingBalanceDate: null })).toEqual({ date: D('2025-11-30'), basis: 'period_end' });
  });
  it.each([false, true])('07F orders balances by their effective dates, not reversed generation dates (reverse=%s)', reverse => {
    const records = [bank({ id: 'november', closingBalance: 1000, statementPeriodEnd: '2025-11-30', statementDate: '2025-12-05' }),
      bank({ id: 'october', closingBalance: 800, statementPeriodEnd: '2025-10-31', statementDate: '2025-12-10' })];
    const before = structuredClone(records);
    const result = selectBankBalance(reverse ? [...records].reverse() : records, D('2025-12-01'));
    expect(result).toMatchObject({ statement: { id: 'november', closingBalance: 1000 },
      evidence: { date: D('2025-11-30'), basis: 'period_end' } });
    expect(records).toEqual(before);
  });
  it('07F uses the attached closing date even when period end would select a different statement', () => {
    const attached = bank({ id: 'attached', closingBalanceDate: '2025-11-28', statementPeriodEnd: '2025-11-30' });
    const newer = bank({ id: 'newer', closingBalanceDate: '2025-11-29', statementPeriodEnd: '2025-11-27', closingBalance: 1200 });
    expect(selectBankBalance([attached, newer], D('2025-11-30'))).toMatchObject({
      statement: { id: 'newer', closingBalance: 1200 }, evidence: { date: D('2025-11-29'), basis: 'closing_balance' },
    });
  });
  it('07F rejects invalid closing dates and excludes applicable dates beyond the historical cutoff', () => {
    const invalid = bank({ id: 'invalid', closingBalanceDate: '2025-02-30', statementDate: 'not a date', closingBalance: 9000 });
    const later = bank({ id: 'later', closingBalanceDate: '2025-12-02', closingBalance: 8000 });
    const valid = bank({ id: 'valid', statementPeriodEnd: '2025-11-30', statementDate: null });
    expect(selectBankBalance([invalid, later, valid], D('2025-12-01')).statement?.id).toBe('valid');
    expect(selectBankBalance([invalid, later], D('2025-12-01')).statement).toBeUndefined();
  });
  it('keeps ordering consistent when older statements are imported later', () => {
    const statements = [{ id: 'new', statementDate: null, statementPeriodEnd: '2025-11-30' },
      { id: 'old', statementDate: '2025-10-02' }];
    expect(selectLatestStatement(statements).statement?.id).toBe('new');
    expect(selectLatestStatement([...statements].reverse()).statement?.id).toBe('new');
  });
  it('discloses undated records and equal-date ambiguity instead of claiming proven recency', () => {
    const records = [{ id: 'b', statementDate: '2025-11-02' }, { id: 'a', statementDate: '2025-11-02' },
      { id: 'unknown', statementDate: null }];
    expect(selectLatestStatement(records)).toMatchObject({ statement: { id: 'a' }, ambiguous: true, undatedCount: 1 });
    expect(selectLatestStatement([...records].reverse()).statement?.id).toBe('a');
  });
  it.each(['closingBalanceDate', 'statementPeriodEnd', 'statementDate', 'lastTransactionDate'] as const)(
    'uses %s on its calendar day without waiting for day end', field => {
      const summary = bank({ [field]: '2025-11-30' });
      const before = structuredClone(summary);
      for (const hour of [0, 12, 23]) {
        expect(selectBankBalance([summary], new Date(2025, 10, 30, hour)).statement).toBe(summary);
      }
      expect(selectBankBalance([summary], new Date(2025, 10, 29, 23, 59, 59, 999)).statement).toBeUndefined();
      expect(selectBankBalance([summary], new Date(2025, 11, 1)).statement).toBe(summary);
      expect(summary).toEqual(before);
    });
  it('does not let a later generation date hide a closing balance already reported for today', () => {
    const summary = bank({ statementDate: '2025-12-05', statementPeriodEnd: '2025-11-30' });
    expect(selectBankBalance([summary], new Date(2025, 10, 30, 12)).statement).toBe(summary);
  });
  it('compares stored bank timestamps by local calendar day without adding transaction-time rules', () => {
    const today = bank({ id: 'today', closingBalanceDate: new Date(2025, 10, 30, 23).toISOString() });
    const tomorrow = bank({ id: 'tomorrow', closingBalanceDate: new Date(2025, 11, 1).toISOString(), closingBalance: 9000 });
    expect(selectBankBalance([tomorrow, today], new Date(2025, 10, 30, 12)).statement).toBe(today);
  });
  it('includes today at month/year and leap-day boundaries but excludes the next day', () => {
    for (const date of [new Date(2024, 1, 29), new Date(2025, 11, 31)]) {
      const next = new Date(date);
      next.setDate(next.getDate() + 1);
      const today = bank({ id: 'today', closingBalanceDate: date.toISOString() });
      const future = bank({ id: 'future', closingBalanceDate: next.toISOString() });
      expect(selectBankBalance([future, today], date).statement).toBe(today);
    }
  });
  it('does not throw or select a dated balance for an invalid cutoff', () => {
    expect(selectBankBalance([bank({ closingBalanceDate: '2025-11-30' })], new Date(NaN)).statement).toBeUndefined();
  });
  it('does not claim an undated snapshot establishes a historical balance', () => {
    expect(selectBankBalance([bank()], new Date('2025-12-01')).statement).toBeUndefined();
    expect(selectBankBalance([bank()], new Date('2025-12-01'), true).statement?.closingBalance).toBe(1000);
  });
});
