import { describe, it, expect } from 'vitest';
import { workbookFile } from '../helpers/workbookFixture';
import { parseXLS } from '@/lib/parsers/xlsParser';
const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const USD = { code: 'USD', symbol: '$', name: 'US Dollar' };

const row = { Date: '2024-01-01', Description: 'Grocery', Amount: 50 };
const parse = (rows: Record<string, unknown>[]) => parseXLS(workbookFile(rows), { defaultCurrency: INR });

describe('real Excel workbook parsing', () => {
  it.each(['test.xls', 'test.xlsx'])('decodes genuine %s bytes and preserves financial fields', async name => {
    const result = await parseXLS(workbookFile([
      { Date: '2024-01-01', Description: 'Grocery', Debit: 50, Credit: '', Balance: 950 },
      { Date: '2024-01-02', Description: 'Salary', Debit: '', Credit: 3000, Balance: 3950 },
    ], name), { defaultCurrency: INR });
    expect(result.fileName).toBe(name);
    expect(result.parsingErrors).toEqual([]);
    expect(result.format).toBe(name.endsWith('.xls') ? 'xls' : 'xlsx');
    expect(result.transactions.map(t => [t.description, t.amount, t.type, t.balance])).toEqual([
      ['Grocery', 50, 'debit', 950], ['Salary', 3000, 'credit', 3950],
    ]);
    expect(result.transactions.every(t => t.transactionSubType === undefined && t.llmConfidence === undefined)).toBe(true);
    expect(result.statementType).toBeNull();
  });
  it.each([['Amount', USD], ['Amount (INR)', INR]] as const)('resolves %s without losing currency provenance', async (header, currency) => {
    const result = await parseXLS(workbookFile([{ Date: '2024-01-01', Description: 'Purchase', [header]: -50 }]), { defaultCurrency: USD });
    expect(result.currency).toEqual(currency);
    expect(result.transactions[0].localCurrency).toEqual(currency);
    expect(result.transactions[0].amount).toBe(50);
  });
  it('rejects multiple worksheets rather than silently choosing one', async () => {
    await expect(parseXLS(workbookFile([row], 'two.xlsx', 2), { defaultCurrency: INR })).rejects.toThrow('multiple worksheets');
  });
  it('rejects corrupt workbook bytes instead of relying on a fabricated decoder exception', async () => {
    const file = new File([new Uint8Array([80, 75, 3, 4, 1, 2])], 'corrupt.xlsx');
    await expect(parseXLS(file, { defaultCurrency: INR })).rejects.toThrow('Failed to parse Excel file');
  });
  it('supports an empty worksheet without inventing transactions', async () => {
    expect((await parse([])).transactions).toEqual([]);
  });
  it('has no financial rows when headers do not describe transactions', async () => {
    expect((await parse([{ Foo: 'bar', Baz: 'qux' }])).transactions).toEqual([]);
  });
  it('handles Excel serial dates without shifting the printed day', async () => {
    const result = await parse([{ ...row, Date: 45292 }]);
    const date = result.transactions[0].date;
    expect([date.getFullYear(), date.getMonth() + 1, date.getDate()]).toEqual([2024, 1, 1]);
  });
  it('retains the explicit card source and raw worksheet text', async () => {
    const result = await parseXLS(workbookFile([row]), { defaultCurrency: INR, statementType: 'credit_card' });
    expect(result.statementType).toBe('credit_card');
    expect(result.transactions[0].sourceType).toBe('credit_card');
    expect(result.rawText).toContain('Sheet: Sheet1');
    expect(result.rawText).toContain('Grocery');
  });
  it.each([
    ['(100)', 100, 'debit'], ['1,000.50', 1000.50, 'credit'],
    ['1.000,50', 1000.50, 'credit'], ['100,50', 100.50, 'credit'],
    [-100, 100, 'debit'],
  ])('parses the entire amount cell %s', async (amount, expected, type) => {
    const result = await parse([{ ...row, Amount: amount }]);
    expect(result.transactions.map(t => [t.amount, t.type])).toEqual([[expected, type]]);
  });
  it.each(['--', '-', '', 0, 'ABC', '1,23,4', '100junk'])('never fabricates a transaction from amount %s', async amount => {
    const result = await parse([{ ...row, Amount: amount }]);
    expect(result.transactions).toEqual([]);
    expect(result.parsingErrors).toHaveLength(amount === 0 ? 0 : 1);
  });
  it.each([
    ['dr', 'debit'], ['withdrawal', 'debit'], ['cr', 'credit'], ['deposit', 'credit'], ['unknown', 'credit'],
  ])('uses type cell %s or the documented sign fallback', async (type, expected) => {
    const result = await parse([{ ...row, Type: type }]);
    expect(result.transactions[0].type).toBe(expected);
  });
  it.each([['Debit', 'debit'], ['Credit', 'credit']])('supports standalone %s columns', async (column, expected) => {
    const result = await parse([{ Date: '2024-01-01', Description: 'Purchase', [column]: 10 }]);
    expect(result.transactions[0].type).toBe(expected);
  });
  it.each([
    { ...row, Date: 'not-a-date' }, { ...row, Amount: 'invalid' },
  ])('reports malformed rows and preserves valid neighboring rows', async bad => {
    const result = await parse([bad, { ...row, Description: 'Valid neighbor' }]);
    expect(result.transactions.map(t => t.description)).toEqual(['Valid neighbor']);
    expect(result.parsingErrors?.length).toBeGreaterThan(0);
    expect(result.warnings?.length).toBeGreaterThan(0);
  });
  it('reports errors when every financial row is malformed', async () => {
    const result = await parse([{ ...row, Date: 'not-a-date' }]);
    expect(result.transactions).toEqual([]);
    expect(result.parsingErrors?.length).toBeGreaterThan(0);
    expect(result.warnings?.length).toBeGreaterThan(0);
  });
  it('retains the established Transaction placeholder when narration is blank', async () => {
    const result = await parse([{ ...row, Description: '' }]);
    expect(result.transactions.map(t => [t.description, t.amount])).toEqual([['Transaction', 50]]);
  });
  it('joins narration columns without borrowing financial fields', async () => {
    const result = await parse([{ Date: '2024-01-01', Description: 'Merchant', Narration: 'Reference 123', Amount: 50 }]);
    expect(result.transactions[0].description).toBe('Merchant — Reference 123');
    expect(result.transactions[0].description).toContain('Reference 123');
    expect(result.transactions[0].description).not.toContain('50');
  });
});
