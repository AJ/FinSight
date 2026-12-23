import { describe, it, expect } from 'vitest';

import { parseCSV as parseCSVWithCurrency } from '@/lib/parsers/csvParser';
import { makeCsvFile } from '../factories';

const USD = { code: 'USD', symbol: '$', name: 'US Dollar' };
const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const parseCSV = (file: File, options: Partial<Parameters<typeof parseCSVWithCurrency>[1]> = {}) =>
  parseCSVWithCurrency(file, { defaultCurrency: INR, ...options });

const BANK_CSV = `Date,Description,Debit,Credit,Balance
01/01/2024,Grocery Store,50.00,,950.00
02/01/2024,Salary,,3000.00,3950.00
03/01/2024,Gas Station,40.00,,3910.00`;

const AMOUNT_ONLY_CSV = `Date,Description,Amount
01/01/2024,Grocery,-50.00
02/01/2024,Salary,3000.00`;

const TYPE_COLUMN_CSV = `Date,Details,Amount,Type
01/01/2024,Coffee,5.00,debit
02/01/2024,Refund,15.00,credit`;

const NARRATION_CSV = `Txn Date,Narration,Withdrawal,Deposit
01/01/2024,ATM Withdrawal,2000.00,
02/01/2024,NEFT Transfer,,50000.00`;

describe('parseCSV', () => {
  it('uses supplied base currency for currency-less rows and the bundle', async () => {
    const result = await parseCSV(makeCsvFile(BANK_CSV), { defaultCurrency: USD });
    expect(result.currency).toEqual(USD);
    expect(result.transactions.map(t => t.localCurrency)).toEqual([USD, USD, USD]);
    expect(result.transactions.map(t => t.amount)).toEqual([50, 3000, 40]);
  });

  it('retains detected INR on rows and the bundle under a USD base', async () => {
    const result = await parseCSV(makeCsvFile(BANK_CSV.replace('Debit', 'Debit (INR)')), { defaultCurrency: USD });
    expect(result.currency).toEqual(INR);
    expect(result.transactions.map(t => t.localCurrency)).toEqual([INR, INR, INR]);
  });

  it('parses bank CSV with debit/credit columns', async () => {
    const result = await parseCSV(makeCsvFile(BANK_CSV));

    expect(result.format).toBe('csv');
    expect(result.statementType).toBeNull();
    expect(result.parsingErrors).toEqual([]);
    expect(result.transactions.map(({ description, amount, type, balance }) => (
      { description, amount, type, balance }
    ))).toEqual([
      { description: 'Grocery Store', amount: 50, type: 'debit', balance: 950 },
      { description: 'Salary', amount: 3000, type: 'credit', balance: 3950 },
      { description: 'Gas Station', amount: 40, type: 'debit', balance: 3910 },
    ]);
  });

  it('parses CSV with single Amount column and sign-based type', async () => {
    const result = await parseCSV(makeCsvFile(AMOUNT_ONLY_CSV));

    expect(result.transactions).toHaveLength(2);
    expect(result.transactions[0].amount).toBe(50);
    expect(result.transactions[0].isDebit).toBe(true);
    expect(result.transactions[1].amount).toBe(3000);
    expect(result.transactions[1].isCredit).toBe(true);
  });

  it('parses CSV with Type column', async () => {
    const result = await parseCSV(makeCsvFile(TYPE_COLUMN_CSV));

    expect(result.transactions).toHaveLength(2);
  });

  it('does NOT assign a subtype — CSV emits type only; classification owns subtype (D1)', async () => {
    // D1: CSV no longer infers a direction-default subtype. The classification pass (run on
    // every import via enrichImportedTransactions) is the subtype authority and sets it later.
    const result = await parseCSV(makeCsvFile(BANK_CSV));

    const grocery = result.transactions[0]; // debit
    expect(grocery.transactionSubType).toBeUndefined();
    expect(grocery.llmConfidence).toBeUndefined();

    const salary = result.transactions[1]; // credit
    expect(salary.transactionSubType).toBeUndefined();
    expect(salary.llmConfidence).toBeUndefined();
  });

  it('parses alternate header names (Narration, Withdrawal, Deposit)', async () => {
    const result = await parseCSV(makeCsvFile(NARRATION_CSV));

    expect(result.transactions).toHaveLength(2);
    expect(result.transactions[0].description).toBe('ATM Withdrawal');
    expect(result.transactions[1].description).toBe('NEFT Transfer');
  });

  it('throws on empty CSV', async () => {
    const csv = 'Date,Description,Amount\n';
    await expect(parseCSV(makeCsvFile(csv))).rejects.toThrow('empty');
  });

  it('throws when no date column found', async () => {
    const csv = 'Description,Amount\nGrocery,50.00\n';
    await expect(parseCSV(makeCsvFile(csv))).rejects.toThrow('date column');
  });

  it('throws when no amount columns found', async () => {
    const csv = 'Date,Description\n01/01/2024,Grocery\n';
    await expect(parseCSV(makeCsvFile(csv))).rejects.toThrow('amount');
  });

  it('handles parenthesized negative amounts', async () => {
    const csv = `Date,Description,Amount
01/01/2024,Refund,(50.00)
02/01/2024,Purchase,100.00`;

    const result = await parseCSV(makeCsvFile(csv));
    expect(result.transactions.map(t => [t.amount, t.type])).toEqual([[50, 'debit'], [100, 'credit']]);
  });

  it('reports rows with empty amounts', async () => {
    const csv = `Date,Description,Debit,Credit
01/01/2024,Grocery,50.00,
02/01/2024,Empty,,
03/01/2024,Salary,,3000.00`;

    const result = await parseCSV(makeCsvFile(csv));
    expect(result.transactions).toHaveLength(2);
    expect(result.parsingErrors).toMatchObject([{ location: 'CSV data record 2' }]);
  });

  it('populates fileName from input file', async () => {
    const result = await parseCSV(makeCsvFile(BANK_CSV));
    expect(result.fileName).toBe('test.csv');
  });

  it('includes rawText in result', async () => {
    const result = await parseCSV(makeCsvFile(BANK_CSV));
    expect(result.rawText).toBe(BANK_CSV);
  });

  it('sets statementType when provided via options', async () => {
    const result = await parseCSV(
      makeCsvFile(BANK_CSV),
      { statementType: 'credit_card' },
    );
    expect(result.statementType).toBe('credit_card');
  });

  it('strips currency symbols from amounts', async () => {
    const csv = `Date,Description,Amount
01/01/2024,Store,₹150.00
02/01/2024,Gas,₹40.00`;

    const result = await parseCSV(makeCsvFile(csv));
    expect(result.transactions).toHaveLength(2);
    expect(result.transactions[0].amount).toBe(150);
    expect(result.transactions[1].amount).toBe(40);
    expect(result.transactions.map(t => t.localCurrency.code)).toEqual(['INR', 'INR']);
  });

  it('handles European number format (comma decimal)', async () => {
    const csv = `Date,Description,Debit,Credit
01/01/2024,Store,"1.234,56",
02/01/2024,Gas,,"40,50"`;

    const result = await parseCSV(makeCsvFile(csv));

    expect(result.transactions).toHaveLength(2);
    expect(result.transactions[0].amount).toBe(1234.56);
    expect(result.transactions[1].amount).toBe(40.50);
  });

  it('defaults description to "Transaction" when empty', async () => {
    const csv = `Date,Description,Debit,Credit
01/01/2024,,50.00,`;

    const result = await parseCSV(makeCsvFile(csv));
    expect(result.transactions[0].description).toBe('Transaction');
  });

  it('captures balance when balance column present', async () => {
    const result = await parseCSV(makeCsvFile(BANK_CSV));
    expect(result.transactions[0].balance).toBe(950);
    expect(result.transactions[1].balance).toBe(3950);
  });

  it('excludes balance when no balance column', async () => {
    const result = await parseCSV(makeCsvFile(AMOUNT_ONLY_CSV));
    expect(result.transactions[0].balance).toBeUndefined();
  });

  it('reports rows with "null" string in amount', async () => {
    const csv = `Date,Description,Debit,Credit
01/01/2024,Valid,50.00,
02/01/2024,BadRow,null,`;

    const result = await parseCSV(makeCsvFile(csv));

    expect(result.transactions).toHaveLength(1);
    expect(result.transactions[0].description).toBe('Valid');
    expect(result.parsingErrors).toMatchObject([{ location: 'CSV data record 2' }]);
  });

  it('reports rows with "--" in amount', async () => {
    const csv = `Date,Description,Debit,Credit
01/01/2024,Valid,50.00,
02/01/2024,BadRow,--,`;

    const result = await parseCSV(makeCsvFile(csv));

    expect(result.transactions).toHaveLength(1);
    expect(result.parsingErrors).toMatchObject([{ location: 'CSV data record 2' }]);
  });

  it('resolves debit/credit type from Type column', async () => {
    const result = await parseCSV(makeCsvFile(TYPE_COLUMN_CSV));

    expect(result.transactions).toHaveLength(2);
    expect(result.transactions[0].isDebit).toBe(true);
    expect(result.transactions[0].amount).toBe(5);
    expect(result.transactions[1].isCredit).toBe(true);
    expect(result.transactions[1].amount).toBe(15);
  });

  it('recognizes type column value "dr" as debit', async () => {
    const csv = `Date,Description,Amount,Type
01/01/2024,ATM,100.00,dr`;
    const result = await parseCSV(makeCsvFile(csv));
    expect(result.transactions[0].isDebit).toBe(true);
  });

  it('recognizes type column value "withdrawal" as debit', async () => {
    const csv = `Date,Description,Amount,Type
01/01/2024,ATM,100.00,withdrawal`;
    const result = await parseCSV(makeCsvFile(csv));
    expect(result.transactions[0].isDebit).toBe(true);
  });

  it('recognizes type column value "expense" as debit', async () => {
    const csv = `Date,Description,Amount,Type
01/01/2024,Coffee,5.00,expense`;
    const result = await parseCSV(makeCsvFile(csv));
    expect(result.transactions[0].isDebit).toBe(true);
  });

  it('recognizes type column value "cr" as credit', async () => {
    const csv = `Date,Description,Amount,Type
01/01/2024,Refund,50.00,cr`;
    const result = await parseCSV(makeCsvFile(csv));
    expect(result.transactions[0].isCredit).toBe(true);
  });

  it('recognizes type column value "deposit" as credit', async () => {
    const csv = `Date,Description,Amount,Type
01/01/2024,Salary,3000.00,deposit`;
    const result = await parseCSV(makeCsvFile(csv));
    expect(result.transactions[0].isCredit).toBe(true);
  });

  it('recognizes type column value "income" as credit', async () => {
    const csv = `Date,Description,Amount,Type
01/01/2024,Salary,3000.00,income`;
    const result = await parseCSV(makeCsvFile(csv));
    expect(result.transactions[0].isCredit).toBe(true);
  });

  it('falls back to sign-based type for unrecognized type column value', async () => {
    const csv = `Date,Description,Amount,Type
01/01/2024,Refund,-50.00,misc`;
    const result = await parseCSV(makeCsvFile(csv));
    expect(result.transactions[0].isDebit).toBe(true);
    expect(result.transactions[0].amount).toBe(50);
  });

  it('parses CSV with only a credit/deposit column (no debit column)', async () => {
    const csv = `Date,Description,Deposit
01/01/2024,Salary,3000.00
02/01/2024,Refund,150.00`;
    const result = await parseCSV(makeCsvFile(csv));
    expect(result.transactions).toHaveLength(2);
    expect(result.transactions[0].isCredit).toBe(true);
    expect(result.transactions[0].amount).toBe(3000);
  });

  it('keeps the preceding record and reports the unterminated CSV field', async () => {
    const csv = `Date,Description,Amount,Type
01/01/2024,Valid,100.00,debit
02/01/2024,"Unclosed quote,300.00,credit`;

    const result = await parseCSV(makeCsvFile(csv));

    expect(result.transactions.map(({ description, type, amount }) => ({ description, type, amount })))
      .toEqual([{ description: 'Valid', type: 'debit', amount: 100 }]);
    expect(result.parsingErrors).toContainEqual(expect.objectContaining({
      errorMessage: 'Quoted field unterminated', location: 'CSV structure', rowIndex: -1,
    }));
    expect(result.parsingErrors).toContainEqual(expect.objectContaining({
      errorMessage: 'Too few fields: expected 4 fields but parsed 2', location: 'CSV data record 2', rowIndex: 1,
    }));
    expect(result.warnings).toEqual(['1 row(s) failed to parse. The file structure has errors. See Review for details and correct the source file before importing again.']);
  });

  it('sets sourceType to CreditCard when statementType is credit_card', async () => {
    const result = await parseCSV(
      makeCsvFile(BANK_CSV),
      { statementType: 'credit_card' },
    );
    expect(result.transactions[0].sourceType).toBe('credit_card');
  });

  it('handles comma-as-thousands separator in large numbers', async () => {
    const csv = `Date,Description,Amount
01/01/2024,Large Purchase,"1,234,567"`;
    const result = await parseCSV(makeCsvFile(csv));
    expect(result.transactions[0].amount).toBe(1234567);
  });

  it('reports the rejected date and keeps the neighboring transaction intact', async () => {
    const csv = `Date,Description,Debit,Credit
not-a-date,Grocery,50.00,
2024-01-02,Salary,,3000.00`;

    const result = await parseCSV(makeCsvFile(csv));

    expect(result.transactions.map(transaction => ({
      day: [transaction.date.getFullYear(), transaction.date.getMonth() + 1, transaction.date.getDate()],
      description: transaction.description,
      amount: transaction.amount,
      type: transaction.type,
    }))).toEqual([{ day: [2024, 1, 2], description: 'Salary', amount: 3000, type: 'credit' }]);
    expect(result.parsingErrors).toEqual([{
      rowIndex: 0,
      location: 'CSV data record 1',
      errorMessage: expect.stringContaining('unparseable date "not-a-date"'),
      rawRow: { Date: 'not-a-date', Description: 'Grocery', Debit: '50.00', Credit: '' },
    }]);
  });

  // ── Debit-only column (no credit column) branch ────────────────────────────

  it('parses CSV with only a debit/withdrawal column (no credit column)', async () => {
    const csv = `Date,Description,Withdrawal
01/01/2024,Grocery,50.00
02/01/2024,Gas,40.00`;
    const result = await parseCSV(makeCsvFile(csv));
    expect(result.transactions).toHaveLength(2);
    expect(result.transactions[0].isDebit).toBe(true);
    expect(result.transactions[0].amount).toBe(50);
    expect(result.transactions[1].isDebit).toBe(true);
    expect(result.transactions[1].amount).toBe(40);
  });

  it('skips rows with zero amount in debit-only column', async () => {
    const csv = `Date,Description,Withdrawal
01/01/2024,Valid,50.00
02/01/2024,Zero,0.00
03/01/2024,Also,30.00`;
    const result = await parseCSV(makeCsvFile(csv));
    expect(result.transactions).toHaveLength(2);
    expect(result.transactions[0].description).toBe('Valid');
    expect(result.transactions[1].description).toBe('Also');
  });

  it('reports rows with empty amount in debit-only column', async () => {
    const csv = `Date,Description,Debit
01/01/2024,Valid,50.00
02/01/2024,Empty,
03/01/2024,Also,30.00`;
    const result = await parseCSV(makeCsvFile(csv));
    expect(result.transactions).toHaveLength(2);
    expect(result.parsingErrors).toMatchObject([{ location: 'CSV data record 2' }]);
  });
});
