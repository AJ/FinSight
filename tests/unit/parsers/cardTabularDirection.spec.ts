import { describe, expect, it } from 'vitest';
import { parseCSV } from '@/lib/parsers/csvParser';
import { parseXLS } from '@/lib/parsers/xlsParser';
import { workbookFile } from '../helpers/workbookFixture';
import type { StatementType } from '@/types/creditCard';
import '@/lib/categorization/categories';
const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const formats = ['csv', 'xls', 'xlsx'] as const;
async function parse(format: typeof formats[number], rows: Record<string, string | number>[], source: StatementType) {
  const options = { defaultCurrency: INR, statementType: source };
  if (format !== 'csv') return parseXLS(workbookFile(rows, 'statement.' + format), options);
  const headers = Object.keys(rows[0]);
  return parseCSV(new File([headers.join(',') + '\n' + rows.map(row => headers.map(header => row[header]).join(',')).join('\n')], 'statement.csv'), options);
}
describe.each(formats)('%s signed amount and balance-summary contracts', format => {
  it('card signed Amount means positive charges and negative credits, without importing summary balances', async () => {
    const result = await parse(format, [
      { Date: '2025-10-01', Description: 'PREVIOUS BALANCE', Amount: 1000 },
      { Date: '2025-10-02', Description: 'Grocery purchase', Amount: 100 },
      { Date: '2025-10-03', Description: 'Payment received', Amount: -200 },
      { Date: '2025-10-04', Description: 'Merchant refund', Amount: -25 },
      { Date: '2025-10-31', Description: 'CLOSING BALANCE', Amount: 875 },
    ], 'credit_card');
    expect(result.parsingErrors).toEqual([]);
    expect(result.transactions.map(row => [row.description, row.amount, row.type, row.sourceType])).toEqual([
      ['Grocery purchase',100,'debit','credit_card'], ['Payment received',200,'credit','credit_card'], ['Merchant refund',25,'credit','credit_card'],
    ]);
  });
  it('bank signed Amount retains positive receipts and negative payments', async () => {
    const result = await parse(format, [
      { Date: '2025-10-01', Description: 'OPENING BALANCE', Amount: 1000 },
      { Date: '2025-10-02', Description: 'Grocery purchase', Amount: -100 },
      { Date: '2025-10-03', Description: 'Salary received', Amount: 200 },
      { Date: '2025-10-31', Description: 'CLOSING BALANCE', Amount: 1100 },
    ], 'bank');
    expect(result.parsingErrors).toEqual([]);
    expect(result.transactions.map(row => [row.description,row.amount,row.type])).toEqual([
      ['Grocery purchase',100,'debit'], ['Salary received',200,'credit'],
    ]);
  });
  it.each(['bank','credit_card'] as const)('explicit direction is authoritative for %s regardless of the sign', async source => {
    const result = await parse(format, [
      { Date: '2025-10-02', Description: 'Purchase', Amount: -100, Type: 'Debit' },
      { Date: '2025-10-03', Description: 'Refund', Amount: 25, Type: 'Credit' },
      { Date: '2025-10-04', Description: 'CLOSING BALANCE', Amount: 20, Type: 'Debit' },
    ], source);
    expect(result.transactions.map(row => [row.description,row.amount,row.type])).toEqual([
      ['Purchase',100,'debit'], ['Refund',25,'credit'], ['CLOSING BALANCE',20,'debit'],
    ]);
  });
  it('does not discard merchants merely containing a balance phrase', async () => {
    const result = await parse(format, [
      { Date: '2025-10-02', Description: 'CLOSING BALANCE COFFEE', Amount: 100 },
      { Date: '2025-10-03', Description: 'PREVIOUS BALANCE MERCHANT', Amount: 25 },
    ], 'credit_card');
    expect(result.transactions.map(row => [row.description,row.amount,row.type])).toEqual([
      ['CLOSING BALANCE COFFEE',100,'debit'], ['PREVIOUS BALANCE MERCHANT',25,'debit'],
    ]);
  });
});
