import { describe, expect, it } from 'vitest';
import { checkMonetaryInputs, resolveAccountCurrency, rolesOf } from '@/lib/analytics';
import { getCurrencyByCode } from '@/lib/parsers/currencyDetector';
import { makeTransaction } from '@tests/unit/factories';

const eur = getCurrencyByCode('EUR')!;
const usd = getCurrencyByCode('USD')!;
const inr = getCurrencyByCode('INR')!;

describe('billed currency resolution', () => {
  it.each([undefined, null, {}, eur])('preserves explicit USD with base %j', base => {
    expect(resolveAccountCurrency(usd, base)).toEqual({ status: 'resolved', currency: usd, basis: 'explicit' });
  });
  it.each([eur, inr])('labels a supplied %j base assumption', base => {
    for (const absent of [undefined, null]) {
      expect(resolveAccountCurrency(absent, base)).toEqual({ status: 'resolved', currency: base, basis: 'base' });
    }
  });
  it('normalizes codes and uses registry display metadata without mutating the input', () => {
    const input = Object.freeze({ code: ' usd ', symbol: 'wrong', name: 'wrong' });
    const result = resolveAccountCurrency(input);
    expect(result).toEqual({ status: 'resolved', currency: usd, basis: 'explicit' });
    if (result.status === 'resolved') expect(result.currency).not.toBe(input);
    expect(input.code).toBe(' usd ');
  });
  it.each([{}, { code: '' }, { code: 'ZZZ' }, { code: 42 }, 'USD', [], 0])('rejects present invalid currency %j without fallback', value => {
    expect(resolveAccountCurrency(value, eur)).toEqual({ status: 'invalid', field: 'currency' });
  });
  it('distinguishes missing base from invalid base', () => {
    expect(resolveAccountCurrency(undefined)).toEqual({ status: 'missing' });
    expect(resolveAccountCurrency(null, {})).toEqual({ status: 'invalid', field: 'baseCurrency' });
  });
});

describe('monetary input readiness', () => {
  it('distinguishes empty inputs from a recorded zero', () => {
    expect(checkMonetaryInputs([], {})).toEqual({ status: 'empty' });
    expect(checkMonetaryInputs([{ id: 'zero', amount: 0, currency: eur }])).toEqual({
      status: 'ready', currency: eur, entryCount: 1, fallbackIds: [],
    });
  });
  it('retains negative and zero entries and tracks only missing-currency assumptions', () => {
    const entries = Object.freeze([
      Object.freeze({ id: 'negative', amount: -10, currency: Object.freeze(eur) }),
      Object.freeze({ id: 'zero', amount: 0 }),
    ]);
    expect(checkMonetaryInputs(entries, eur)).toEqual({ status: 'ready', currency: eur, entryCount: 2, fallbackIds: ['zero'] });
    expect(entries[0].amount).toBe(-10);
    expect(entries[1]).not.toHaveProperty('currency');
  });
  it.each([null, undefined, NaN, Infinity, -Infinity])('blocks unusable amount %s without dropping its row', amount => {
    expect(checkMonetaryInputs([{ id: 'bad', amount, currency: eur }])).toMatchObject({
      status: 'blocked', issues: [{ kind: 'invalid_amount', id: 'bad' }],
    });
  });
  it('reports all independent problems, including currency conflicts despite invalid amounts', () => {
    const result = checkMonetaryInputs([
      { id: 'usd', amount: 10, currency: usd },
      { id: 'eur', amount: NaN, currency: eur },
      { id: 'missing', amount: undefined },
      { id: 'invalid', amount: 4, currency: { code: 'ZZZ' } },
    ]);
    expect(result).toEqual({ status: 'blocked', entryCount: 4, fallbackIds: [], codes: ['EUR', 'USD'], issues: [
      { kind: 'invalid_amount', id: 'eur' },
      { kind: 'invalid_amount', id: 'missing' },
      { kind: 'missing_currency', id: 'missing' },
      { kind: 'invalid_currency', id: 'invalid', field: 'currency' },
      { kind: 'mixed_currencies', ids: ['usd', 'eur'], codes: ['EUR', 'USD'] },
    ] });
    expect(result).not.toHaveProperty('currency');
    expect(result).not.toHaveProperty('amount');
  });
  it('does not net opposing amounts across currencies or let base relabel them', () => {
    expect(checkMonetaryInputs([
      { id: 'a', amount: 10, currency: usd }, { id: 'b', amount: -10, currency: eur },
    ], inr)).toMatchObject({ status: 'blocked', codes: ['EUR', 'USD'] });
  });
  it('checks zero-valued currencies too', () => {
    expect(checkMonetaryInputs([
      { id: 'a', amount: 0, currency: usd }, { id: 'b', amount: 0, currency: eur },
    ])).toMatchObject({ status: 'blocked', codes: ['EUR', 'USD'] });
  });
  it('reports fallback conflicts and invalid fallback without substituting a display currency', () => {
    expect(checkMonetaryInputs([{ id: 'usd', amount: 1, currency: usd }, { id: 'base', amount: 2 }], eur))
      .toMatchObject({ status: 'blocked', fallbackIds: ['base'], codes: ['EUR', 'USD'] });
    expect(checkMonetaryInputs([{ id: 'base', amount: 2 }], {})).toMatchObject({
      status: 'blocked', issues: [{ kind: 'invalid_currency', id: 'base', field: 'baseCurrency' }],
    });
  });
  it('resolves list row units even when combining those rows is blocked, without retained state', () => {
    const rows = [{ id: 'a', amount: 1, currency: usd }, { id: 'b', amount: 2, currency: eur }];
    expect(checkMonetaryInputs(rows).status).toBe('blocked');
    expect(rows.map(row => resolveAccountCurrency(row.currency))).toEqual([
      { status: 'resolved', currency: usd, basis: 'explicit' }, { status: 'resolved', currency: eur, basis: 'explicit' },
    ]);
    expect(checkMonetaryInputs(rows.slice(0, 1))).toMatchObject({ status: 'ready', currency: usd });
  });
  it('uses billed currency and central roles to exclude foreign transfers, but not foreign purchases', () => {
    const purchase = makeTransaction({ amount: 852.58, localCurrency: 'INR', originalCurrency: 'USD', originalAmount: 9.65,
      isInternationalTransaction: true, transactionSubType: 'purchase' });
    const transfer = makeTransaction({ amount: 20, localCurrency: 'USD', transactionSubType: 'self_transfer' });
    const foreignPurchase = makeTransaction({ amount: 20, localCurrency: 'USD', transactionSubType: 'purchase' });
    const inputs = (rows: typeof purchase[]) => rows.filter(row => rolesOf(row).includes('spend'))
      .map(row => ({ id: row.id, amount: row.amount, currency: row.localCurrency }));
    expect(checkMonetaryInputs(inputs([purchase, transfer]))).toMatchObject({ status: 'ready', currency: inr, entryCount: 1 });
    expect(checkMonetaryInputs(inputs([purchase, transfer, foreignPurchase]))).toMatchObject({ status: 'blocked', codes: ['INR', 'USD'] });
    expect(purchase.originalCurrency?.code).toBe('USD');
    expect(purchase.amount).toBe(852.58);
  });
});
