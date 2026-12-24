import { describe, it, expect } from 'vitest';
import * as XLSX from 'xlsx';
import { parseCSV } from '@/lib/parsers/csvParser';
import { parseXLS } from '@/lib/parsers/xlsParser';
import { makeCsvFile } from '../factories';
import { workbookFile } from '../helpers/workbookFixture';

const options = { defaultCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' } };
const formats = ['2024-Jan-15', '2024 January 15', 'Jan-15-2024', '15.Jan.2024',
  '15 01 2024', '15 Jan2024', '15-Jan24', '15/01/2024 15:00 IST',
  '2024-01-15 14:30:15.000', '15/01/2024 15:00 GMT+05:30', '15/01/2024 15:00 +0530', '20240115', '15/01/2024'];

describe('date compatibility at real import boundaries', () => {
  for (const format of ['csv', 'xls', 'xlsx']) {
    it(`retains valid timestamp rows and rejects invalid dates in ${format}`, async () => {
      const values = [...formats, '15/01/0024', '15/01/2024 15:00 GMT+9999'];
      const rows = values.map(Date => ({ Date, Description: 'Store', Amount: -100 }));
      const result = format === 'csv'
        ? await parseCSV(makeCsvFile(['Date,Description,Amount', ...values.map(d => d + ',Store,-100')].join('\n')), options)
        : await parseXLS(workbookFile(rows, 'dates.' + format), options);
      expect(result.transactions.map(t => t.date)).toEqual(formats.map(() => new Date(2024, 0, 15)));
      expect(result.parsingErrors?.map(e => e.rawRow.Date)).toEqual(values.slice(-2));
    });
  }
  for (const extension of ['xls', 'xlsx']) {
    it.each([undefined, false, true])(`decodes ${extension} numeric date cells with date1904=%s without changing printed calendar days`, async date1904 => {
      const dates = [
        { serial1900: 32874, serial1904: 31412, expected: new Date(1990, 0, 1) },
        { serial1900: 45306, serial1904: 43844, expected: new Date(2024, 0, 15) },
        { serial1900: 45351, serial1904: 43889, expected: new Date(2024, 1, 29) },
        { serial1900: 45657, serial1904: 44195, expected: new Date(2024, 11, 31) },
        { serial1900: 45658, serial1904: 44196, expected: new Date(2025, 0, 1) },
        { serial1900: 73415, serial1904: 71953, expected: new Date(2100, 11, 31) },
      ];
      const file = workbookFile([
        ...dates.map((day, index) => ({ Date: date1904 ? day.serial1904 : day.serial1900,
          Description: `Recorded purchase ${index}`, Amount: -(index + 1) * 10 })),
        { Date: (date1904 ? 44377 : 45839) + 0.99, Description: 'Late-evening spreadsheet date', Amount: -70 },
        { Date: '2025-02-28', Description: 'Text date remains text', Amount: -80 },
      ], `calendar-dates.${extension}`, 1, date1904);
      const result = await parseXLS(file, options);
      expect(result.parsingErrors).toEqual([]);
      expect(result.transactions.map(transaction => transaction.date)).toEqual([
        ...dates.map(day => day.expected), new Date(2025, 6, 1), new Date(2025, 1, 28),
      ]);
      expect(result.transactions.map(transaction => [transaction.amount, transaction.type]))
        .toEqual([[10, 'debit'], [20, 'debit'], [30, 'debit'], [40, 'debit'], [50, 'debit'], [60, 'debit'], [70, 'debit'], [80, 'debit']]);
    });

    it(`reports invalid ${extension} serial/text dates in a 1904 workbook without losing a valid neighbour`, async () => {
      const result = await parseXLS(workbookFile([
        ...[0, -1, 100001, '43889', '2023-02-29'].map((Date, index) => ({ Date, Description: `Invalid date ${index}`, Amount: -10 })),
        { Date: 43889, Description: 'Valid leap-day neighbour', Amount: -25 },
      ], `invalid-calendar-dates.${extension}`, 1, true), options);
      expect(result.transactions.map(transaction => [transaction.description, transaction.date, transaction.amount]))
        .toEqual([['Valid leap-day neighbour', new Date(2024, 1, 29), 25]]);
      expect(result.parsingErrors).toHaveLength(5);
      expect(result.parsingErrors?.map(error => error.rawRow.Description))
        .toEqual(['Invalid date 0', 'Invalid date 1', 'Invalid date 2', 'Invalid date 3', 'Invalid date 4']);
      expect(result.warnings.join(' ')).toContain('5 row(s) failed to parse');
    });
  }
  it('keeps genuine CSV date formats and reports invalid numeric dates with the original row', async () => {
    const csv = ['Date,Description,Amount', ...formats.map(date => `${date},Purchase,-10`), '33,Invalid date,-10'].join('\n');
    const result = await parseCSV(makeCsvFile(csv), options);
    expect(result.transactions).toHaveLength(formats.length);
    expect(result.transactions.map(t => t.date)).toEqual(formats.map(() => new Date(2024, 0, 15)));
    expect(result.transactions.map(t => t.amount)).toEqual(formats.map(() => 10));
    expect(result.parsingErrors).toHaveLength(1);
    expect(result.parsingErrors?.[0].rawRow).toMatchObject({ Date: '33', Description: 'Invalid date' });
    expect(result.warnings.join(' ')).toContain('1 row(s) failed to parse');
  });

  it('uses real spreadsheet decoding, preserving text dates and Excel serial dates', async () => {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet([
      ...formats.map(Date => ({ Date, Description: 'Purchase', Amount: -10 })),
      { Date: 45306, Description: 'Excel date', Amount: -20 },
      { Date: '33', Description: 'Invalid date', Amount: -30 },
    ]), 'Transactions');
    const bytes: ArrayBuffer = XLSX.write(workbook, { type: 'array', bookType: 'xlsx' });
    const result = await parseXLS(new File([bytes], 'dates.xlsx'), options);
    expect(result.transactions).toHaveLength(formats.length + 1);
    expect(result.transactions.slice(0, formats.length).map(t => t.date)).toEqual(formats.map(() => new Date(2024, 0, 15)));
    // A numeric worksheet date carries a calendar day, not an instant at the historical epoch.
    const serialDate = result.transactions.at(-1)!.date;
    expect([serialDate.getFullYear(), serialDate.getMonth(), serialDate.getDate()]).toEqual([2024, 0, 15]);
    expect(result.transactions.at(-1)?.amount).toBe(20);
    expect(result.parsingErrors).toHaveLength(1);
    expect(result.parsingErrors?.[0].rawRow).toMatchObject({ Date: '33', Description: 'Invalid date' });
    expect(result.warnings.join(' ')).toContain('1 row(s) failed to parse');
  });
});
