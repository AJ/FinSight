import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import Papa from 'papaparse';
import { parseCSV } from '@/lib/parsers/csvParser';
import { parseXLS } from '@/lib/parsers/xlsParser';
import { readFileSync } from 'node:fs';

type Cells = (string | number)[][];
const INR = { code: 'INR', name: 'Indian Rupee', symbol: '₹' };
const date = '2025-01-01';
const header = ['Date', 'Description', 'Amount'];
const debit = [date, 'Market', -500];

function excel(cells: Cells, format: 'xls' | 'xlsx', customize?: (sheet: XLSX.WorkSheet) => void) {
  const sheet = XLSX.utils.aoa_to_sheet(cells);
  customize?.(sheet);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, 'Transactions');
  return new File([XLSX.write(book, { type: 'array', bookType: format === 'xls' ? 'biff8' : 'xlsx' })], 'test.' + format);
}

describe.each(['csv', 'xls', 'xlsx'] as const)('%s transaction evidence', format => {
  function parse(cells: Cells, statementType: 'bank' | 'credit_card' = 'bank', defaultCurrency = INR) {
    const options = { statementType, defaultCurrency };
    return format === 'csv' ? parseCSV(new File([Papa.unparse(cells)], 'test.csv'), options)
      : parseXLS(excel(cells, format), options);
  }
  it('ignores unrelated text and uses only the billed price and currency', async () => {
    const result = await parse([
      ['Date', 'Description', 'Original Amount', 'Original Currency', 'Billed (INR)', 'Billing Currency', 'Credit Limit'],
      [date, 'USD purchase', 20, 'USD', -1700, 'INR', 50000],
      [date, 'Try again', 5, 'GBP', -500, 'INR', 50000],
    ]);
    expect(result.parsingErrors).toEqual([]);
    expect(result.transactions.map(t => [t.amount, t.type, t.localCurrency.code])).toEqual([
      [1700, 'debit', 'INR'], [500, 'debit', 'INR'],
    ]);
    const plain = await parse([header, [date, 'Try again', -20], [date, 'USD purchase', '-INR 500']]);
    expect(plain.transactions.map(t => t.localCurrency.code)).toEqual(['INR', 'INR']);
  });
  it('uses the entire file and keeps an ambiguous sign compatible with later evidence', async () => {
    const result = await parse([header, [date, 'Shop', '$10'], ...Array(21).fill(debit), [date, 'Final', 'AUD 15']]);
    expect(result.transactions).toHaveLength(23);
    expect(result.transactions.every(t => t.localCurrency.code === 'AUD')).toBe(true);
    expect(result.currency?.code).toBe('AUD');
    const preferred = await parse([header, [date, 'Shop', '$10']], 'bank', { code: 'CAD', name: 'Canadian Dollar', symbol: 'C$' });
    expect(preferred.transactions[0].localCurrency.code).toBe('CAD');
    for (const [mark, code] of [['$', 'USD'], ['¥', 'JPY']]) {
      expect((await parse([header, [date, 'Shop', mark + '25']])).currency?.code).toBe(code);
    }
  });
  it('recognizes a currency in a heading or a separate column without borrowing it for narration', async () => {
    const usd = { code: 'USD', name: 'US Dollar', symbol: '$' };
    for (const label of ['Amount (₹)', 'Amount INR']) {
      expect((await parse([['Date', label], [date, 100]], 'bank', usd)).currency?.code).toBe('INR');
    }
    const result = await parse([['Date', 'Amount', 'Currency'], [date, 9, 'CHF']]);
    expect(result.transactions[0]).toMatchObject({ description: 'Transaction', localCurrency: { code: 'CHF' } });
  });
  it('rejects conflicting currency evidence and missing billed columns', async () => {
    await expect(parse([header, [date, 'A', '₹150'], [date, 'B', '$40']])).rejects.toThrow(/conflicting billed currencies/i);
    await expect(parse([[...header, 'Currency'], [...debit, 'USD'], [...debit, 'EUR']])).rejects.toThrow(/conflicting/i);
    await expect(parse([['Date', 'Original Amount'], [date, 12]])).rejects.toThrow(/ambiguous/i);
    expect((await parse([[...header, 'Currency'], [...debit, 'XYZ']])).parsingErrors).toHaveLength(1);
  });
  it('keeps credit limits and available balances out of the posting and running balance', async () => {
    const x = await parse([[...header, 'Credit Limit', 'Available Balance', 'Running Balance'], [...debit, 50000, 4000, 3500]]);
    expect(x.transactions).toMatchObject([{ amount: 500, type: 'debit', balance: 3500 }]);
  });
  it('respects dedicated indicators and keeps the instrument separate from the transaction type', async () => {
    const bank = await parse([[...header, 'Dr/Cr'], [date, 'Store', 500, 'D'], [date, 'Refund', -20, 'C'], [...debit, '?']]);
    expect(bank.transactions.map(t => t.type)).toEqual(['debit', 'credit']);
    expect(bank.parsingErrors).toMatchObject([{ rowIndex: 2 }]);
    const card = await parse([[...header, 'Type'], [date, 'Store', 500, 'Credit Card Purchase']], 'credit_card');
    expect(card.transactions[0].type).toBe('debit');
    const refund = await parse([[...header, 'Type'], [date, 'Refund', 99, 'Debit Card Refund']]);
    const instrument = await parse([[...header, 'Type'], [date, 'Market', 99, 'Credit Card Purchase']]);
    expect(instrument.transactions[0].type).toBe('debit');
    expect(refund.transactions[0].type).toBe('credit');
  });
  it('keeps the genuine movement and reports a contradictory zero', async () => {
    const x = await parse([[...header, 'Debit', 'Credit'], [...debit, 0, 0], [date, 'Zero', 0, 0, 0], [...debit, 500, 0]]);
    expect(x.transactions).toMatchObject([{ amount: 500, type: 'debit' }]);
    expect(x.parsingErrors).toMatchObject([{ rowIndex: 0 }]);
  });
  it('distinguishes balance snapshots, actual transactions and conflicting totals', async () => {
    const x = await parse([[...header, 'Type', 'Balance'], [date, 'OPENING BALANCE', 5000, '', 5000],
      [date, 'Purchase', 20, 'Debit', 4980], [date, 'Closing Balance', '', '', 4980],
      [date, 'Closing Balance', 10, 'Debit', 4970], [date, 'Closing Balance', 123, '', 4970]]);
    expect(x.transactions.map(t => t.amount)).toEqual([20, 10]);
    expect(x.parsingErrors).toMatchObject([{ rowIndex: 4 }]);
  });
  it('uses clock-bearing dates and reports only dates affected by conflicting orders', async () => {
    const rows = [['11/02/2025 09:30:00', 'A', -1], ['11/20/2025 09:30:00', 'B', -2]];
    const x = await parse([header, ...rows]);
    expect(x.transactions.map(t => [t.date.getMonth() + 1, t.date.getDate()])).toEqual([[11, 2], [11, 20]]);
    const y = await parse([header, ...rows, ['20/11/2025', 'C', -3], debit]);
    expect(y.parsingErrors).toMatchObject([{ rowIndex: 0 }]);
    expect(y.transactions.map(t => t.amount)).toEqual([2, 3, 500]);
  });
});

describe.each(['xls', 'xlsx'] as const)('%s original cell data', format => {
  const cells = [['Date', 'Description', 'Debit', 'Credit', 'Balance'], [date, 'Store', 100, '', 500]];
  it('uses currency formatting without rounding the stored number', async () => {
    const file = excel(cells, format, sheet => { sheet.C2 = { t: 'n', v: 123.456, z: '"USD"0.00' }; });
    const result = await parseXLS(file, { defaultCurrency: INR });
    expect(result.transactions).toMatchObject([{ amount: 123.456, localCurrency: { code: 'USD' } }]);
  });
  it.each(['C2', 'E2'])('rejects an error in %s even alongside a valid amount', async address => {
    const file = excel(cells, format, sheet => {
      if (address === 'C2') sheet.D2 = { t: 'n', v: 25 };
      sheet[address] = { t: 'e', v: 7 };
    });
    const result = await parseXLS(file, { defaultCurrency: INR });
    expect(result.transactions).toEqual([]);
    expect(result.parsingErrors).toMatchObject([{ location: 'Worksheet row 2', errorMessage: expect.stringContaining('Excel error') }]);
  });
});

it('requires a saved result for an XLSX formula even on the first data row', async () => {
  const file = excel([['Date', 'Description', 'Debit', 'Credit'], [date, 'A', 0, 25], [date, 'B', 0, '']], 'xlsx', sheet => {
    sheet.C2 = { t: 'n', f: '10+2' };
    sheet.C3 = { t: 'n', f: '10+2', v: 12 };
  });
  const x = await parseXLS(file, { defaultCurrency: INR });
  expect(x.parsingErrors).toMatchObject([{ location: 'Worksheet row 2', errorMessage: expect.stringContaining('no saved result') }]);
  expect(x.transactions).toMatchObject([{ description: 'B', amount: 12 }]);
});

it.each([['bank_statement_valid', 7, 0], ['cc_clean', 10, 0], ['bank_noisy', 17, 3]] as const)(
  'preserves INR in the existing %s fixture', async (name, count, failures) => {
    const file = new File([readFileSync('tests/fixtures/' + name + '.csv', 'utf8')], name + '.csv');
    const result = await parseCSV(file, { defaultCurrency: INR, statementType: name === 'cc_clean' ? 'credit_card' : 'bank' });
    expect(result.transactions).toHaveLength(count);
    expect(result.transactions.every(t => t.localCurrency.code === 'INR')).toBe(true);
    expect(result.parsingErrors).toHaveLength(failures);
  });
