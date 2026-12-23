import { describe, expect, it } from 'vitest';
import { isFiniteMonetaryNumber, parseMonetaryCell } from '@/lib/parsers/monetaryCell';
import { parseTabularAmounts } from '@/lib/parsers/tabularAmounts';
import { detectColumns } from '@/lib/parsers/columnDetection';
import { parseCellAmount } from '@/lib/verification/structuredRowParser';
import { validateTransactions, validateBankSummary, validateCCSummary } from '@/lib/verification/validationEngine';
import { verifyStatement } from '@/lib/verification/verificationEngine';
import { makeTransaction } from '../factories';
import { CURRENCY_DB } from '@/lib/parsers/currencyDetector';

describe('shared whole-cell monetary parser', () => {
  it('recognizes registered currency codes and symbols without changing the value', () => {
    for (const currency of CURRENCY_DB) {
      for (const mark of [currency.code, currency.symbol, ...currency.aliases ?? []]) {
        for (const input of [mark + '100', mark + ' 100', '100' + mark, '100 ' + mark]) {
          expect(parseMonetaryCell(input), input).toEqual({
            kind: 'value', value: 100, currency: { text: mark, codes: expect.arrayContaining([currency.code]) },
          });
        }
      }
    }
  });
  it.each([
    ['1000', 1000], ['0', 0], [0, 0], [1000, 1000], ['.50', .5],
    ['1,234', 1234], ['1,234,567.89', 1234567.89], ['12,34,567.89', 1234567.89],
    ['1,23,456', 123456], ['1.234,56', 1234.56], ['40,50', 40.5], ['1.234', 1.234],
    ['₹150.00', 150], ['$40.00', 40], ['INR 100.25', 100.25], ['100.25 USD', 100.25],
    ['Rs. 100', 100], ['-₹100', -100], ['₹-100', -100], ['(₹100)', -100],
    ['+ 430.00', 430], ['(100)', -100], [' ( 100.50 ) ', -100.5],
  ])('preserves %s as %s', (raw, expected) => {
    expect(parseMonetaryCell(raw)).toMatchObject({ kind: 'value', value: expected });
  });

  it.each([
    ['HK$100', 'HKD'], ['100R$', 'BRL'], ['E£100', 'EGP'], ['100rmb', 'CNY'],
    ['CA$100', 'CAD'], ['100US$', 'USD'], ['SFr 100', 'CHF'], ['₫100', 'VND'],
    ['100円', 'JPY'], ['100元人民币', null], ['100HK$USD', null],
  ])('preserves the exact meaning of %s', (text, code) => {
    expect(parseMonetaryCell(text!)).toEqual(code === null ? expect.objectContaining({ kind: 'invalid' })
      : { kind: 'value', value: 100, currency: { text: text!.replace('100', '').trim(), codes: [code] } });
  });

  it('rejects a long malformed suffix and preserves internal spacing errors', () => {
    expect(parseMonetaryCell('1' + ' '.repeat(10000) + 'X').kind).toBe('invalid');
    expect(parseMonetaryCell('12 34 USD').kind).toBe('invalid');
  });

  it.each(['1e3', '1E3', '12.34.56', '12,3456', '1,2,345', '12 34', '12abc', 'abc12',
    '--12', '(+12)', '-(12)', '12DR', '12CR', 'INR USD 12', '0x10', '12.',
    '1,234,56', '1234,567', '9'.repeat(400), Infinity, -Infinity, NaN, true, {}, []])(
    'rejects the entire malformed value %s', raw => {
      expect(parseMonetaryCell(raw).kind).toBe('invalid');
    });

  it.each([undefined, null, '', ' ', '-', '--', 'null', 'NULL'])('distinguishes missing %s', raw => {
    expect(parseMonetaryCell(raw)).toEqual({ kind: 'missing' });
  });

  it('does not treat invalid values as missing in numeric-only PDF JSON validation', () => {
    for (const value of ['100', '1e3', Infinity, NaN, null]) expect(isFiniteMonetaryNumber(value)).toBe(false);
    expect(isFiniteMonetaryNumber(1000)).toBe(true);
    for (const amount of ['100', '1e3', Infinity, NaN]) {
      expect(validateTransactions({ transactions: [{ date: '2025-01-01', description: 'Shop', type: 'debit', amount }] }).valid).toBe(false);
    }
    expect(validateBankSummary({ closingBalance: '100' }).valid).toBe(false);
    expect(validateCCSummary({ totalDue: '100' }).valid).toBe(false);
    expect(validateTransactions({ transactions: [], openingBalance: '100' }).valid).toBe(false);
    expect(validateTransactions({ transactions: [{ date: '2025-01-01', description: 'Shop', type: 'debit', amount: 100, balance: '100' }] }).valid).toBe(false);
  });
});

describe('shared tabular adapter', () => {
  const mapping = detectColumns(['Date', 'Description', 'Debit', 'Credit', 'Balance']);
  it('reports invalid Debit even when Credit is valid', () => {
    expect(parseTabularAmounts({ Debit: 'bad', Credit: '200' }, mapping)).toMatchObject({
      ok: false, errorMessage: 'The Debit column contains an invalid value ("bad"). Enter a valid monetary amount.',
    });
  });
  it('preserves empty directional cells, zero balance and ignores unrelated references', () => {
    expect(parseTabularAmounts({ Debit: '', Credit: '200', Balance: 0, Reference: '12abc' }, mapping)).toEqual({
      ok: true, values: { debit: null, credit: 200, amount: null, balance: 0 },
    });
  });
  it('does not silently discard a malformed optional balance', () => {
    expect(parseTabularAmounts({ Debit: 100, Balance: '12.34.56' }, mapping)).toMatchObject({ ok: false });
  });
});

describe('PDF source verification shares the monetary grammar', () => {
  it.each(['1e3', '0x10', '12.34.56', '12,3456', '12abc'])('rejects %s', value => {
    expect(parseCellAmount(value)).toBeNaN();
  });
  it.each([['220.00 Cr', 220], ['+ 430.00', 430], ['1.234,56', 1234.56]])(
    'preserves existing direction decorations and supported format %s', (raw, amount) => {
      expect(parseCellAmount(raw)).toBe(amount);
    });
  it.each(['12.34.56', '12.34abc', '12.34e3', '12.34,56'])('cannot verify a prefix of %s through fallback or source-line bonus', raw => {
    const tx = makeTransaction({ date: '2025-01-01', description: 'Coffee Shop', amount: 12.34,
      type: 'debit', sourceLine: 2 });
    const source = `Date||Description||Debit\n01/01/2025||Coffee Shop||${raw}`;
    const result = verifyStatement(source, [tx], { kind: 'bank' });
    expect(result.verified).toHaveLength(0);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].verification.amountMatched).toBe(false);
    expect(result.rejected[0].verification.lineMatched).not.toBe(true);
  });
  it('does not remove punctuation to manufacture source amount evidence', () => {
    const tx = makeTransaction({ date: '2025-01-01', description: 'Coffee Shop', amount: 1234,
      type: 'debit', sourceLine: 1 });
    const result = verifyStatement('01/01/2025 Coffee Shop 12@34 debit', [tx], { kind: 'bank' });
    expect(result.verified).toHaveLength(0);
    expect(result.rejected[0].verification.amountMatched).toBe(false);
    expect(result.rejected[0].verification.lineMatched).not.toBe(true);
  });
  it.each([['debit', 'dr'], ['debit', 'debit'], ['credit', 'cr'], ['credit', 'credit']] as const)(
    'retains existing progressive %s evidence %s', (type, suffix) => {
      const tx = makeTransaction({ date: '2025-01-01', description: 'Coffee Shop', amount: 100, type });
      const report = verifyStatement(`01/01/2025 Coffee Shop 100.00${suffix}`, [tx], { kind: 'bank' });
      expect(report.verified).toHaveLength(1);
      expect(report.verified[0].verification.typeMatched).toBe(true);
    });
});
