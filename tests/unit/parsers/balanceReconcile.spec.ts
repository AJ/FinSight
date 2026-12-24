import { describe, it, expect } from 'vitest';
import { reconcileBalances, pickBoundaryBalances } from '@/lib/parsers/balanceReconcile';

describe('pickBoundaryBalances', () => {
  it('takes the first non-null opening and the last non-null closing across chunks', () => {
    const out = pickBoundaryBalances([
      { openingBalance: 100, closingBalance: null },
      { openingBalance: null, closingBalance: null },
      { openingBalance: 999, closingBalance: 500 },
    ]);
    expect(out).toEqual({ openingBalance: 100, closingBalance: 500 });
  });

  it('returns nulls when no chunk has a value', () => {
    expect(pickBoundaryBalances([null, { openingBalance: null, closingBalance: null }]))
      .toEqual({ openingBalance: null, closingBalance: null });
  });

  it('skips null/undefined chunk entries', () => {
    const out = pickBoundaryBalances([undefined, null, { openingBalance: 50, closingBalance: 75 }]);
    expect(out).toEqual({ openingBalance: 50, closingBalance: 75 });
  });
});

describe('reconcileBalances — labelled endpoints only', () => {
  const base = { summaryOpening: null, summaryClosing: null, txnOpening: null, txnClosing: null,
    totalDebits: 100, totalCredits: 0 };

  it('prefers labelled table endpoints when they reconcile', () => {
    expect(reconcileBalances({ ...base, summaryOpening: 2000, summaryClosing: 1900,
      txnOpening: 1000, txnClosing: 900 })).toMatchObject({
      openingBalance: 1000, closingBalance: 900, openingSource: 'transactions', closingSource: 'transactions',
    });
  });
  it('uses labelled summary values when table endpoints are absent', () => {
    expect(reconcileBalances({ ...base, summaryOpening: 1000, summaryClosing: 900 })).toMatchObject({
      openingBalance: 1000, closingBalance: 900, openingSource: 'summary', closingSource: 'summary',
    });
  });
  it.each([
    { summaryOpening: null, summaryClosing: 900, openingBalance: null, closingBalance: 900 },
    { summaryOpening: 1000, summaryClosing: null, openingBalance: 1000, closingBalance: null },
    { summaryOpening: null, summaryClosing: null, openingBalance: null, closingBalance: null },
  ])('preserves missing labelled endpoints: %j', ({ summaryOpening, summaryClosing, openingBalance, closingBalance }) => {
    expect(reconcileBalances({ ...base, summaryOpening, summaryClosing })).toMatchObject({ openingBalance, closingBalance });
  });
  it.each([0, -1000])('retains a legitimate labelled opening of %s', opening => {
    expect(reconcileBalances({ ...base, summaryOpening: opening, summaryClosing: opening - 100 })).toMatchObject({
      openingBalance: opening, closingBalance: opening - 100,
    });
  });
  it('warns and retains labelled values when totals genuinely disagree', () => {
    const result = reconcileBalances({ ...base, summaryOpening: 1000, summaryClosing: 800 });
    expect(result).toMatchObject({ openingBalance: 1000, closingBalance: 800 });
    expect(result.warning).toContain('No balance source pair reconciled');
  });
  it('warns about disagreeing labelled sources, without hiding either mismatch', () => {
    const result = reconcileBalances({ ...base, summaryOpening: 2000, summaryClosing: 1900,
      txnOpening: 1000, txnClosing: 900 });
    expect(result.warning).toContain('Opening balance differs');
    expect(result.warning).toContain('Closing balance differs');
  });
  it.each([0.01, 0.001, 1])('does not prefer a table balance off by %s over an exact summary', gap => {
    const result = reconcileBalances({ ...base, txnOpening: 500, txnClosing: 400 + gap, summaryClosing: 400 });
    expect(result.closingSource).toBe('summary');
    expect(result.warning).toContain('Closing balance differs');
  });
  it('does not treat floating point addition noise as a real difference', () => {
    expect(reconcileBalances({ ...base, txnOpening: 1, txnClosing: 0.7, totalDebits: 0.1 + 0.2 }).warning).toBeUndefined();
  });
});
