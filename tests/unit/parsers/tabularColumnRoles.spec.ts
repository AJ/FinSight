import { describe, expect, it } from 'vitest';
import Papa from 'papaparse';
import { detectColumns } from '@/lib/parsers/columnDetection';
import { parseCSV } from '@/lib/parsers/csvParser';
import { parseXLS } from '@/lib/parsers/xlsParser';
import { computeFlowMetrics } from '@/lib/analytics';
import { CategorizedBy, TransactionType } from '@/types';
import type { StatementType } from '@/types/creditCard';
import { workbookFile } from '../helpers/workbookFixture';
import '@/lib/categorization/categories';

const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const formats = ['csv', 'xls', 'xlsx'] as const;
type Format = typeof formats[number];
type Row = Record<string, string | number>;
const ambiguousLayouts: Row[] = [
  { Amount: 100, 'Original Amount': 1 }, { Debit: 100, 'Debit Amount': 200 },
  { 'Debit/Credit Amount': 100 },
];

function parse(format: Format, rows: Row[], statementType: StatementType = 'bank') {
  const file = format === 'csv'
    ? new File([Papa.unparse(rows)], 'column-roles.csv')
    : workbookFile(rows, `column-roles.${format}`);
  const options = { statementType, defaultCurrency: INR };
  return format === 'csv' ? parseCSV(file, options) : parseXLS(file, options);
}

describe('exclusive financial header roles', () => {
  it.each(['Debit Amount', 'Withdrawal Amount', 'Amount (Dr)', 'Amount-DR'])('%s identifies only a debit amount', header => {
    expect(detectColumns(['Date', 'Description', header])).toMatchObject({
      debitCol: header, creditCol: null, amountCol: null, typeCol: null,
    });
  });

  it.each(['Dr/Cr', 'CR / DR', 'Debit/Credit', 'Transaction Type (Debit/Credit)'])('%s identifies direction text, never numeric amounts', header => {
    expect(detectColumns(['Date', 'Description', 'Amount', header])).toMatchObject({
      debitCol: null, creditCol: null, amountCol: 'Amount', typeCol: header,
    });
  });

  it('keeps balance and date qualifiers out of numeric direction roles', () => {
    expect(detectColumns(['Credit Date', 'Description', 'Amount', 'Debit Balance'])).toMatchObject({
      dateCol: 'Credit Date', balanceCol: 'Debit Balance', amountCol: 'Amount', debitCol: null, creditCol: null,
    });
  });

  it('does not confuse the card source name with a direction column', () => {
    expect(detectColumns(['Date', 'Description', 'Credit Card Transaction Amount'])).toMatchObject({
      amountCol: 'Credit Card Transaction Amount', debitCol: null, creditCol: null,
    });
  });

  it.each([
    ['Amount', 'Original Amount'], ['Debit', 'Debit Amount'],
    ['Credit', 'Credit Amount'], ['Type', 'Dr/Cr'], ['Debit/Credit Amount'],
  ])('rejects ambiguous financial headers %j', (...headers) => {
    expect(() => detectColumns(['Date', 'Description', ...headers])).toThrow(/ambiguous/i);
  });
});

describe.each(formats)('%s preserves column direction through the real parser', format => {
  it.each(['bank', 'credit_card'] as const)('uses Debit Amount for %s regardless of sign conventions', async source => {
    const result = await parse(format, [{ Date: '2025-11-10', Description: 'Grocery purchase', 'Debit Amount': 100 }], source);
    expect(result.parsingErrors).toEqual([]);
    expect(result.transactions.map(row => [row.description, row.amount, row.type, row.sourceType])).toEqual([
      ['Grocery purchase', 100, 'debit', source],
    ]);
  });

  it.each(['bank', 'credit_card'] as const)('uses Credit Amount for %s regardless of sign conventions', async source => {
    const result = await parse(format, [{ Date: '2025-11-10', Description: 'Recorded credit', 'Credit Amount': 25 }], source);
    expect(result.parsingErrors).toEqual([]);
    expect(result.transactions.map(row => [row.amount, row.type, row.sourceType])).toEqual([[25, 'credit', source]]);
  });

  it.each(['Dr/Cr', 'Dr / Cr', 'Debit/Credit', 'Transaction Type (Debit/Credit)'])('reads %s as text direction and preserves bank cash flow', async header => {
    const result = await parse(format, [
      { Date: '2025-11-10', Description: 'Grocery purchase', Amount: 100, [header]: 'DR' },
      { Date: '2025-11-11', Description: 'Salary received', Amount: 25, [header]: 'CR' },
    ]);
    expect(result.parsingErrors).toEqual([]);
    expect(result.transactions.map(row => [row.amount, row.type])).toEqual([[100, 'debit'], [25, 'credit']]);
    // Human classifications supply purpose; real central accounting supplies totals.
    const classified = result.transactions.map(row => row.cloneWith({
      transactionSubType: row.type === TransactionType.Debit ? 'purchase' : 'income',
      category: row.type === TransactionType.Debit ? 'groceries' : 'income', categorizedBy: CategorizedBy.Manual,
    }));
    const flow = computeFlowMetrics(classified, { start: new Date(2025, 10, 1), end: new Date(2025, 11, 1) }, 'bank');
    expect({ inflow: flow.inflow, outflow: flow.outflow, ncf: flow.ncf }).toEqual({ inflow: 25, outflow: 100, ncf: -75 });
  });

  it('keeps named directional columns authoritative beside an unrelated generic Amount', async () => {
    const result = await parse(format, [
      { Date: '2025-11-10', Description: 'Grocery purchase', 'Debit Amount': 100, Amount: -999, Type: 'Credit' },
    ]);
    expect(result.parsingErrors).toEqual([]);
    expect(result.transactions.map(row => [row.amount, row.type])).toEqual([[100, 'debit']]);
  });

  it('does not confuse a Balance Amount with the transaction Amount', async () => {
    const result = await parse(format, [{ Date: '2025-11-10', Description: 'Purchase', 'Balance Amount': 900, Amount: -100 }]);
    expect(result.parsingErrors).toEqual([]);
    expect(result.transactions.map(row => [row.amount, row.type, row.balance])).toEqual([[100, 'debit', 900]]);
  });

  it('preserves separate directional amounts and rejects two populated sides', async () => {
    const result = await parse(format, [
      { Date: '2025-11-10', Description: 'Purchase', 'Debit Amount': 100, 'Credit Amount': '' },
      { Date: '2025-11-11', Description: 'Receipt', 'Debit Amount': '', 'Credit Amount': 25 },
      { Date: '2025-11-12', Description: 'Ambiguous movement', 'Debit Amount': 40, 'Credit Amount': 10 },
    ]);
    expect(result.transactions.map(row => [row.amount, row.type])).toEqual([[100, 'debit'], [25, 'credit']]);
    expect(result.parsingErrors).toHaveLength(1);
    expect(result.parsingErrors?.[0].errorMessage).toMatch(/both.*nonzero/);
  });

  it.each(['Amount (Dr)', 'Amount(Cr)', 'Amount-DR'])('recognizes direction across punctuation in %s', async header => {
    const result = await parse(format, [{ Date: '2025-11-10', Description: 'Movement', [header]: 100 }]);
    expect(result.parsingErrors).toEqual([]);
    expect(result.transactions.map(row => [row.amount, row.type])).toEqual([[100, header.includes('Cr') ? 'credit' : 'debit']]);
  });

  it('reports contradictory direction text without inventing a direction or dropping neighboring rows', async () => {
    const result = await parse(format, [
      { Date: '2025-11-10', Description: 'Purchase', Amount: 100, 'Dr/Cr': 'DR' },
      { Date: '2025-11-11', Description: 'Conflicting direction', Amount: 25, 'Dr/Cr': 'Debit/Credit' },
    ]);
    expect(result.transactions.map(row => [row.amount, row.type])).toEqual([[100, 'debit']]);
    expect(result.parsingErrors).toHaveLength(1);
    expect(result.parsingErrors?.[0].errorMessage).toMatch(/direction.*(ambiguous|both)|both.*direction/i);
  });

  it.each(ambiguousLayouts)('rejects an ambiguous amount layout before producing transactions: %j', async columns => {
    await expect(parse(format, [{ Date: '2025-11-10', Description: 'Unsafe layout', ...columns }])).rejects.toThrow(/ambiguous/i);
  });
});
