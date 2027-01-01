import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import Papa from 'papaparse';
import { parseCSV } from '@/lib/parsers/csvParser';
import { parseXLS } from '@/lib/parsers/xlsParser';
import { Transaction } from '@/models/Transaction';
import { makeCsvFile } from '../factories';

const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
type Format = 'csv' | 'xls' | 'xlsx';
const calendar = (date: Date) => [date.getFullYear(), date.getMonth() + 1, date.getDate()];

async function parse(format: Format, dates: (string | number)[]) {
  const rows = [['Date', 'Description', 'Amount', 'Type'],
    ...dates.map((date, index) => [date, `Synthetic ${index}`, index + 1, index % 2 ? 'credit' : 'debit'])];
  if (format === 'csv') return parseCSV(makeCsvFile(Papa.unparse(rows)), { defaultCurrency: INR });
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Transactions');
  const bytes: ArrayBuffer = XLSX.write(workbook, { type: 'array', bookType: format === 'xls' ? 'biff8' : 'xlsx' });
  const file = new File([bytes], `dates.${format}`);
  Object.defineProperty(file, 'arrayBuffer', { value: async () => bytes });
  return parseXLS(file, { defaultCurrency: INR });
}

describe.each(['csv', 'xls', 'xlsx'] as const)('A-07 %s text-date order', format => {
  it.each(['07.15.2025', '07.15.25', '07.15.2025 09:10'])('recognizes %s in a later row', async anchor => {
    const result = await parse(format, ['04.07.2025', anchor]);
    expect(result.parsingErrors).toEqual([]);
    expect(result.transactions.map(tx => calendar(tx.date))).toEqual([[2025, 4, 7], [2025, 7, 15]]);
  });
  it('respects dotted day-first dates and rejects invalid supporting dates', async () => {
    const result = await parse(format, ['04.07.25', '15.07.25', '02.29.2025']);
    expect(result.transactions.map(tx => calendar(tx.date))).toEqual([[2025, 7, 4], [2025, 7, 15]]);
    expect(result.parsingErrors).toHaveLength(1);
  });
  it('uses later month-first evidence and preserves dates through serialization', async () => {
    const result = await parse(format, ['11/02/2025', '11/20/2025']);
    expect(result.parsingErrors).toEqual([]);
    expect(result.transactions.map(tx => calendar(tx.date))).toEqual([[2025, 11, 2], [2025, 11, 20]]);
    expect(result.transactions.map(tx => [tx.description, tx.amount, tx.type])).toEqual([
      ['Synthetic 0', 1, 'debit'], ['Synthetic 1', 2, 'credit'],
    ]);
    const restored = result.transactions.map(tx => Transaction.fromJSON(JSON.parse(JSON.stringify(tx.toJSON()))));
    expect(restored.map(tx => calendar(tx.date))).toEqual([[2025, 11, 2], [2025, 11, 20]]);
    expect(restored.map(tx => [tx.amount, tx.type])).toEqual([[1, 'debit'], [2, 'credit']]);
  });

  it('uses later day-first evidence', async () => {
    const result = await parse(format, ['02/11/2025', '20/11/2025']);
    expect(result.parsingErrors).toEqual([]);
    expect(result.transactions.map(tx => calendar(tx.date))).toEqual([[2025, 11, 2], [2025, 11, 20]]);
  });

  it('retains day-first default when all text dates are ambiguous', async () => {
    const result = await parse(format, ['02/03/2025', '04/05/2025']);
    expect(result.parsingErrors).toEqual([]);
    expect(result.transactions.map(tx => calendar(tx.date))).toEqual([[2025, 3, 2], [2025, 5, 4]]);
  });

  it('keeps ISO and named-month dates independent of the preference', async () => {
    const result = await parse(format, ['2025-11-02', '20 Nov 2025', '11/25/2025']);
    expect(result.parsingErrors).toEqual([]);
    expect(result.transactions.map(tx => calendar(tx.date))).toEqual([[2025, 11, 2], [2025, 11, 20], [2025, 11, 25]]);
  });

  it.each([29, 30])('uses evidence anywhere in the file, including record index %s', async evidenceIndex => {
    const dates = Array.from({ length: evidenceIndex }, () => '11/02/2025');
    dates.push('11/20/2025');
    const result = await parse(format, dates);
    expect(result.parsingErrors).toEqual([]);
    expect(result.transactions).toHaveLength(dates.length);
    expect(calendar(result.transactions[0].date)).toEqual([2025, 11, 2]);
    expect(calendar(result.transactions[evidenceIndex].date)).toEqual([2025, 11, 20]);
  });

  it('retains failed-row diagnostics alongside correctly dated rows', async () => {
    const result = await parse(format, ['11/02/2025', 'not-a-date', '11/20/2025']);
    expect(result.transactions.map(tx => calendar(tx.date))).toEqual([[2025, 11, 2], [2025, 11, 20]]);
    expect(result.parsingErrors).toHaveLength(1);
    expect(result.parsingErrors[0].location).toBe(format === 'csv' ? 'CSV data record 2' : 'Worksheet row 3');
    expect(result.parsingErrors[0].errorMessage).toContain('unparseable date');
    expect(result.warnings).toEqual([expect.stringContaining('1 row(s) failed to parse')]);
  });

  it('handles an empty worksheet/input without date-order evidence', async () => {
    if (format === 'csv') {
      await expect(parse(format, [])).rejects.toThrow('CSV file is empty or has no data rows');
      return;
    }
    const result = await parse(format, []);
    expect(result.transactions).toEqual([]);
    expect(result.parsingErrors).toEqual([]);
  });
});

describe.each(['xls', 'xlsx'] as const)('A-07 %s native numeric dates', format => {
  it('does not treat serial dates as text-order votes', async () => {
    const result = await parse(format, [45292, '11/02/2025', '11/20/2025']);
    expect(result.parsingErrors).toEqual([]);
    expect(result.transactions.map(tx => calendar(tx.date))).toEqual([[2024, 1, 1], [2025, 11, 2], [2025, 11, 20]]);
  });

  it('preserves numeric dates with no text-date evidence', async () => {
    const result = await parse(format, [45292, 45293]);
    expect(result.parsingErrors).toEqual([]);
    expect(result.transactions.map(tx => calendar(tx.date))).toEqual([[2024, 1, 1], [2024, 1, 2]]);
  });
});
