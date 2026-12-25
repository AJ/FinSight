import { describe, expect, it } from 'vitest';
import { readStoredJSON, readStoredRecords, readStoredReview, validateTransactionShape } from '../../utils/financialAssertions';

const valid = {
  id: 'row-1', date: '2025-01-20T00:00:00.000Z', description: 'Grocery purchase',
  amount: 100, type: 'debit', sourceType: 'bank', category: 'groceries',
  localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
};

describe('canonical transaction assertions used by browser tests', () => {
  it.each([0, 100, 852.58])('accepts a finite reviewed amount of %s', amount => {
    expect(validateTransactionShape({ ...valid, amount }, 0)).toEqual([]);
  });

  it.each([
    { name: 'nonsense date', change: { date: 'not-a-date' } },
    { name: 'calendar overflow', change: { date: '2025-02-30' } },
    { name: 'negative amount', change: { amount: -100 } },
    { name: 'NaN amount', change: { amount: NaN } },
    { name: 'infinite amount', change: { amount: Infinity } },
    { name: 'empty description', change: { description: ' ' } },
    { name: 'missing description', change: { description: undefined } },
    { name: 'missing category', change: { category: undefined } },
    { name: 'object instead of category ID', change: { category: { id: 'groceries' } } },
    { name: 'missing source', change: { sourceType: undefined } },
    { name: 'invalid source', change: { sourceType: 'unknown' } },
    { name: 'numeric identity', change: { id: 1 } },
    { name: 'malformed currency code', change: { localCurrency: { code: 'US', symbol: '$', name: 'Dollar' } } },
  ])('rejects $name instead of reporting a valid row', ({ change }) => {
    expect(validateTransactionShape({ ...valid, ...change }, 2).length).toBeGreaterThan(0);
  });

  it.each([null, [], false, 1])('rejects non-record row %j', row => {
    expect(validateTransactionShape(row, 1)).toEqual(['Tx 1: row is not an object']);
  });

  it.each(['2024-02-29', '2025-01-20T23:59:59.123+05:30', '2025-01-20T00:01:00-07:00'])(
    'accepts an actual recorded calendar date or timestamp %s', date => {
      expect(validateTransactionShape({ ...valid, date, type: 'credit', sourceType: 'credit_card' }, 0)).toEqual([]);
    },
  );

  it.each([
    { date: '2025-01-20T24:00:00Z' }, { date: '2025-13-01' }, { date: '2025-00-20' },
    { amount: '100' }, { type: 'DR' }, { id: '' },
    { localCurrency: 'INR' }, { localCurrency: { code: 'INR', symbol: ' ', name: 'Indian Rupee' } },
  ])('does not call malformed canonical fields valid: %j', change => {
    expect(validateTransactionShape({ ...valid, ...change }, 0).length).toBeGreaterThan(0);
  });
});

describe('strict recorded JSON readers', () => {
  const path = ['state', 'transactions'];

  it('preserves duplicates and explicit empty arrays without filtering or repairing', () => {
    expect(readStoredRecords(JSON.stringify({ state: { transactions: [valid, valid] } }), 'ledger', path)).toEqual([valid, valid]);
    expect(readStoredRecords('{"state":{"transactions":[]}}', 'ledger', path)).toEqual([]);
    expect(readStoredJSON('0', 'number')).toBe(0);
  });

  it('requires explicit permission for an absent key, without permitting corrupt contents', () => {
    expect(() => readStoredRecords(null, 'ledger', path)).toThrow('Expected ledger to exist');
    expect(readStoredRecords(null, 'ledger', path, { allowMissing: true })).toEqual([]);
    expect(readStoredJSON(null, 'ledger', { allowMissing: true })).toBeNull();
    expect(() => readStoredRecords('{bad}', 'ledger', path, { allowMissing: true })).toThrow('valid JSON');
  });

  it.each(['', '{bad}', 'null', '[]', '{}', '{"state":null}', '{"transactions":[]}',
    '{"state":{"transactions":null}}', '{"state":{"transactions":{}}}',
    '{"state":{"transactions":[null]}}', '{"state":{"transactions":[[]]}}'])(
    'throws instead of converting %s into no saved transactions', raw => {
      expect(() => readStoredRecords(raw, 'ledger', path)).toThrow();
    },
  );

  it('does not hide the bad sibling in an otherwise valid saved array', () => {
    expect(() => readStoredRecords(JSON.stringify({ state: { transactions: [valid, false, valid] } }), 'ledger', path))
      .toThrow('ledger.state.transactions[1]');
  });

  it('does not print malformed financial payloads in the helper error', () => {
    expect(() => readStoredJSON('{"PRIVATE_SENTINEL":', 'ledger')).toThrow(/^Expected valid JSON in test storage: ledger\.$/);
  });

  it('preserves actual review contents including nullable summary and additional metadata', () => {
    const session = { transactions: [valid], statementSummary: null, statementType: null,
      currency: valid.localCurrency, verificationReport: {}, fileName: 'sample.csv' };
    expect(readStoredReview(JSON.stringify(session))).toEqual(session);
    expect(readStoredReview('{"transactions":[]}')).toEqual({ transactions: [] });
  });

  it('allows a missing review only when requested, never malformed review contents', () => {
    expect(() => readStoredReview(null)).toThrow('Expected review-session-v1 to exist');
    expect(readStoredReview(null, { allowMissing: true })).toBeNull();
    expect(() => readStoredReview('null', { allowMissing: true })).toThrow('to be an object');
  });

  it.each([{ transactions: null }, { transactions: [false] }, { transactions: [], currency: 'INR' },
    { transactions: [], verificationReport: [] }, { transactions: [], statementSummary: 1 },
    { transactions: [], statementType: 3 }])('rejects malformed declared review fields %j', session => {
    expect(() => readStoredReview(JSON.stringify(session))).toThrow();
  });
});
