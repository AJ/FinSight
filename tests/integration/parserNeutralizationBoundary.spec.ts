import { describe, it, expect } from 'vitest';
import * as XLSX from 'xlsx';
import { calendarDateKey } from '@/lib/dateFormatter';
import { extractStatementBundleFromFile } from '@/lib/parsers/extractStatementBundle';
import { parseCSV } from '@/lib/parsers/csvParser';
import { parseXLS } from '@/lib/parsers/xlsParser';

function createCsvFile(contents: string, name = 'statement.csv'): File {
  return new File([contents], name, { type: 'text/csv' });
}

function createSpreadsheetFile(rows: Array<Record<string, string | number>>, name = 'statement.xlsx'): File {
  const worksheet = XLSX.utils.json_to_sheet(rows);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Sheet1');
  const legacy = name.toLowerCase().endsWith('.xls');
  const array: ArrayBuffer = XLSX.write(workbook, { type: 'array', bookType: legacy ? 'biff8' : 'xlsx' });
  expect(Array.from(new Uint8Array(array).slice(0, legacy ? 8 : 4))).toEqual(
    legacy ? [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] : [0x50, 0x4b, 0x03, 0x04],
  );
  return new File([array], name, {
    type: legacy ? 'application/vnd.ms-excel' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
}

const defaultCurrency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const formats = ['csv', 'xls', 'xlsx'] as const;

function statement(format: typeof formats[number], invalid = false, card = false) {
  const name = 'statement.' + format.toUpperCase();
  const credit = card ? 'Card payment' : 'Salary';
  const debit = invalid ? '12.34.56' : 250.75;
  if (format === 'csv') return createCsvFile([
    'Date,Description,Debit,Credit,Balance',
    `2024-01-20,${credit},,5000,10000`,
    `2024-01-21,Coffee,${debit},,9749.25`,
  ].join('\n'), name);
  return createSpreadsheetFile([
    { Date: '2024-01-20', Description: credit, Credit: 5000, Balance: 10000 },
    { Date: '2024-01-21', Description: 'Coffee', Debit: debit, Balance: 9749.25 },
  ], name);
}

describe('statement file routing and extraction before classification', () => {
  describe.each(formats)('%s', format => {
    it.each([undefined, 'bank', 'credit_card'] as const)('retains financial fields for source %s', async statementType => {
      const card = statementType === 'credit_card';
      const file = statement(format, false, card);
      const result = await extractStatementBundleFromFile({ file, defaultCurrency, statementType });
      expect(result.format).toBe(format);
      expect(result.fileName).toBe(file.name);
      expect(result.statementType).toBe(statementType ?? null);
      expect(result.statementSummary).toBeNull();
      expect(result.verificationInputs).toBeUndefined();
      expect(result.errors).toEqual([]);
      expect(result.parsingErrors).toEqual([]);
      expect(result.currency?.code).toBe('INR');
      // Without an explicit selection each transaction defaults to a bank posting.
      const source = statementType ?? 'bank';
      expect(result.transactions.map(row => [calendarDateKey(row.date), row.description, row.type,
        row.amount, row.localCurrency.code, row.sourceType, row.balance])).toEqual([
        ['2024-01-20', card ? 'Card payment' : 'Salary', 'credit', 5000, 'INR', source, 10000],
        ['2024-01-21', 'Coffee', 'debit', 250.75, 'INR', source, 9749.25],
      ]);
    });

    it('retains the valid row and identifies the malformed second amount', async () => {
      const result = await extractStatementBundleFromFile({ file: statement(format, true), defaultCurrency });
      expect(result.transactions).toMatchObject([{ description: 'Salary', type: 'credit', amount: 5000 }]);
      expect(result.parsingErrors).toMatchObject([{
        location: format === 'csv' ? 'CSV data record 2' : 'Worksheet row 3',
        errorMessage: expect.stringMatching(/amount|debit/i),
      }]);
    });
  });

  it.each(['xls', 'xlsx'] as const)('rejects a %s file cut halfway through a real workbook', async format => {
    const original = statement(format);
    const truncated = new File([original.slice(0, Math.floor(original.size / 2))], original.name, { type: original.type });
    await expect(extractStatementBundleFromFile({ file: truncated, defaultCurrency }))
      .rejects.toThrow('Failed to parse Excel file');
  });

  it('parseCSV returns a neutral extraction bundle', async () => {
    const csvLines = [
      'Date,Description,Debit,Credit,Balance',
      '2024-01-20,Salary,,5000,10000',
      '2024-01-21,Coffee,250,,9750',
    ];
    const file = createCsvFile(csvLines.join('\n'));

    const bundle = await parseCSV(file, { defaultCurrency });

    expect(bundle.format).toBe('csv');
    expect(bundle.fileName).toBe('statement.csv');
    expect(bundle.transactions).toHaveLength(2);
    expect(bundle.statementType).toBeNull();
    expect(bundle.statementSummary).toBeNull();
    expect(bundle.verificationInputs).toBeUndefined();
    expect(bundle.parsingErrors).toEqual([]);
    expect(bundle.rawText).toContain('Salary');
  });

  it('parseXLS returns a neutral extraction bundle', async () => {
    const file = createSpreadsheetFile([
      {
        Date: '2024-01-20',
        Description: 'Salary',
        Credit: 5000,
        Balance: 10000,
      },
      {
        Date: '2024-01-21',
        Description: 'Coffee',
        Debit: 250,
        Balance: 9750,
      },
    ]);

    const bundle = await parseXLS(file, { defaultCurrency });

    expect(bundle.format).toBe('xlsx');
    expect(bundle.fileName).toBe('statement.xlsx');
    expect(bundle.transactions).toHaveLength(2);
    expect(bundle.statementType).toBeNull();
    expect(bundle.statementSummary).toBeNull();
    expect(bundle.verificationInputs).toBeUndefined();
    expect(bundle.parsingErrors).toEqual([]);
    expect(bundle.rawText).toContain('Sheet: Sheet1');
  });

  it('extractStatementBundleFromFile keeps tabular imports on the neutral parser contract', async () => {
    const csvLines = [
      'Date,Description,Debit,Credit',
      '2024-01-20,Refund,,304',
    ];
    const file = createCsvFile(csvLines.join('\n'));

    const bundle = await extractStatementBundleFromFile({
      file,
      defaultCurrency,
    });

    expect(bundle.format).toBe('csv');
    expect(bundle.transactions).toHaveLength(1);
    expect(bundle.verificationInputs).toBeUndefined();
    expect(bundle.errors).toEqual([]);
    expect(bundle.transactions[0]).toMatchObject({ description: 'Refund', type: 'credit', amount: 304 });
  });

  it('extractStatementBundleFromFile requires explicit llm config for pdf parsing', async () => {
    const file = new File(['fake pdf'], 'statement.pdf', { type: 'application/pdf' });

    await expect(
      extractStatementBundleFromFile({
        file,
        defaultCurrency,
      }),
    ).rejects.toThrow('LLM runtime configuration is required for PDF statement parsing.');
  });

  it('extractStatementBundleFromFile routes .xlsx files to parseXLS', async () => {
    const file = createSpreadsheetFile([
      { Date: '2024-01-20', Description: 'Salary', Credit: 5000, Balance: 10000 },
    ]);

    const bundle = await extractStatementBundleFromFile({
      file,
      defaultCurrency,
    });

    expect(bundle.format).toBe('xlsx');
    expect(bundle.transactions).toHaveLength(1);
    expect(bundle.transactions[0].description).toBe('Salary');
  });

  it('extractStatementBundleFromFile routes .xls files to parseXLS', async () => {
    const file = createSpreadsheetFile([
      { Date: '2024-01-20', Description: 'Coffee', Debit: 250, Balance: 9750 },
    ], 'statement.xls');

    const bundle = await extractStatementBundleFromFile({
      file,
      defaultCurrency,
    });

    expect(bundle.format).toBe('xls');
    expect(bundle.transactions).toHaveLength(1);
    expect(bundle.transactions[0]).toMatchObject({ description: 'Coffee', amount: 250, type: 'debit' });
  });

  it('extractStatementBundleFromFile throws on unsupported format', async () => {
    const file = new File(['some text'], 'data.txt', { type: 'text/plain' });

    await expect(
      extractStatementBundleFromFile({
        file,
        defaultCurrency,
      }),
    ).rejects.toThrow('Unsupported file format');
  });

  it.each(['xls', 'xlsx'])('rejects a truncated %s workbook instead of claiming a successful empty import', async format => {
    const bytes = format === 'xls'
      ? [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]
      : [0x50, 0x4b, 0x03, 0x04];
    const file = new File([new Uint8Array(bytes)], `truncated.${format}`);
    await expect(extractStatementBundleFromFile({ file,
      defaultCurrency,
    })).rejects.toThrow('Failed to parse Excel file');
  });
});
