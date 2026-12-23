import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import Papa from 'papaparse';
import { parseCSV } from '@/lib/parsers/csvParser';
import { parseXLS } from '@/lib/parsers/xlsParser';
import { makeCsvFile } from '../factories';

const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const formats = ['csv', 'xls', 'xlsx'] as const;
async function parse(format: typeof formats[number], rows: unknown[][]) {
  if (format === 'csv') return parseCSV(makeCsvFile(Papa.unparse(rows)), { defaultCurrency: INR });
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), 'Transactions');
  const bytes: ArrayBuffer = XLSX.write(book, { type: 'array', bookType: format === 'xls' ? 'biff8' : 'xlsx' });
  const file = new File([bytes], `amounts.${format}`);
  Object.defineProperty(file, 'arrayBuffer', { value: async () => bytes });
  return parseXLS(file, { defaultCurrency: INR });
}

describe.each(formats)('%s monetary import', format => {
  it.each([[100, 20], [100, 100], [-100, 20], [100, -20]])(
    'reports dual-populated Debit %s and Credit %s without creating a transaction', async (debit, credit) => {
      const result = await parse(format, [['Date', 'Description', 'Debit', 'Credit'],
        ['2025-01-01', 'Good', 50, ''], ['2025-01-02', 'Ambiguous', debit, credit]]);
      expect(result.transactions.map(t => [t.description, t.amount, t.type])).toEqual([['Good', 50, 'debit']]);
      expect(result.parsingErrors).toHaveLength(1);
      expect(result.parsingErrors[0].location).toBe(format === 'csv' ? 'CSV data record 2' : 'Worksheet row 3');
      expect(result.parsingErrors[0].errorMessage).toContain('both "Debit" and "Credit" contain nonzero amounts');
      expect(String(result.parsingErrors[0].rawRow.Debit)).toBe(String(debit));
      expect(String(result.parsingErrors[0].rawRow.Credit)).toBe(String(credit));
    });
  it('preserves ordinary one-sided rows and explicit zero-movement skipping', async () => {
    const pairs = [[100, 0], [0, 200], [-100, 0], [0, -200], [100, ''], ['', 200], [100, '--'], ['-', 200]];
    const result = await parse(format, [['Date', 'Description', 'Debit', 'Credit'],
      ...pairs.map(([debit, credit], i) => ['2025-01-01', `One-sided ${i}`, debit, credit]),
      ['2025-01-02', 'No movement', 0, 0]]);
    expect(result.parsingErrors).toEqual([]);
    expect(result.transactions.map(t => [t.amount, t.type])).toEqual([
      [100, 'debit'], [200, 'credit'], [100, 'debit'], [200, 'credit'],
      [100, 'debit'], [200, 'credit'], [100, 'debit'], [200, 'credit'],
    ]);
  });
  it('preserves supported monetary formats, direction and balances through the real parser', async () => {
    const values = ['₹1,234.50', '1.234,56', '12,34,567.89', '(100.25)', 1000];
    const result = await parse(format, [['Date', 'Description', 'Debit', 'Credit', 'Balance'],
      ...values.map((value, i) => ['2025-01-01', `Merchant ${i}`, value, '', 0]),
      ['2025-01-02', 'Refund', '', '40,50', '200']]);
    expect(result.parsingErrors).toEqual([]);
    expect(result.transactions.map(t => [t.amount, t.type, t.balance])).toEqual([
      [1234.5, 'debit', 0], [1234.56, 'debit', 0], [1234567.89, 'debit', 0],
      [100.25, 'debit', 0], [1000, 'debit', 0], [40.5, 'credit', 200],
    ]);
  });
  it('skips formatted zeros only after validating all columns', async () => {
    const result = await parse(format, [['Date', 'Description', 'Debit', 'Credit', 'Balance'],
      ['2025-01-01', 'Zero', 'INR 0.00', ' - ', 120],
      ['2025-01-02', 'Zero', '(0.00)', 'null', 120],
      ['2025-01-03', 'Refund', '.00', 200, 320],
      ['2025-01-04', 'Invalid', '0', 'broken', 320],
      ['2025-01-05', 'Invalid', '0', '', 'bad']]);
    expect(result.transactions.map(t => [t.type, t.amount, t.balance])).toEqual([['credit', 200, 320]]);
    expect(result.parsingErrors.map(e => e.rowIndex)).toEqual([3, 4]);
  });

  it('retains the billed currency and value for explicit and attached forms', async () => {
    for (const [text, code] of [['HK$500','HKD'], ['500USD','USD'], ['RMB 500','CNY'], ['E£500','EGP']]) {
      const result = await parse(format, [['Date','Description','Amount'],
        ['2025-01-01','Shop',text], ['2025-01-02','Zero','.00']]);
      expect(result.parsingErrors).toEqual([]);
      expect(result.currency?.code).toBe(code);
      expect(result.transactions.map(t => [t.localCurrency.code, t.amount])).toEqual([[code, 500]]);
    }
  });
  // SheetJS's BIFF8 fixture writer truncates text at 255 characters. An XLS
  // overflow test using 400 characters would not contain the requested input.
  const invalidValues = ['1e3', '12.34.56', '12,3456', '12abc',
    ...(format === 'xls' ? [] : ['9'.repeat(400)])];
  it.each(invalidValues)('rejects %s but retains valid rows and source diagnostics', async value => {
    const result = await parse(format, [['Date', 'Description', 'Amount'],
      ['2025-01-01', 'Valid', -100], ['2025-01-02', 'Bad', value]]);
    expect(result.transactions.map(t => t.amount)).toEqual([100]);
    expect(result.parsingErrors).toHaveLength(1);
    expect(result.parsingErrors[0].rawRow.Amount).toBe(value);
    expect(result.parsingErrors[0].location).toBe(format === 'csv' ? 'CSV data record 2' : 'Worksheet row 3');
    expect(result.parsingErrors[0].errorMessage).toContain('The Amount column contains an invalid value');
  });
});
