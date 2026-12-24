import { describe, it, expect } from 'vitest';
import {
  parseStructuredRows,
  parseCellAmount,
  determineTypeFromColumns,
} from '@/lib/verification/structuredRowParser';

describe('PDF completeness design evidence — not a transaction inventory', () => {
  it('retains both distinct tax rows despite equal dates and amounts', () => {
    // Captured identifiers from lines 51 and 62; shortened table layout is controlled.
    const result = parseStructuredRows([
      'Date||Description||Amount',
      '04/10/2025||IGST-VPS2627827578833 (Ref# VT252780075038820000102)||3.26',
      'Date||Description||Amount',
      '04/10/2025||IGST-VPS2627827578836 (Ref# VT252780075038820000103)||3.26',
    ].join('\n'));
    expect(result?.rows).toHaveLength(2);
    expect(result?.rows.map(row => row.cells.description)).toEqual([
      'IGST-VPS2627827578833 (Ref# VT252780075038820000102)',
      'IGST-VPS2627827578836 (Ref# VT252780075038820000103)',
    ]);
    // rowIndex is an internal position, not the printed source reference.
    expect(result?.rows.map(row => row.rowIndex)).toEqual([0, 2]);
  });

  it('includes a dated balance alongside purchases, so date and money do not prove a transaction', () => {
    const result = parseStructuredRows([
      'Date||Description||Amount',
      '01/10/2025||Balance brought forward||500.00',
      '02/10/2025||Merchant||100.00',
    ].join('\n'));
    expect(result?.rows).toHaveLength(2);
    expect(result?.rows[0].cells).toEqual({ date: '01/10/2025', description: 'Balance brought forward', amount: '500.00' });
  });

  it('keeps a wrapped description as another row rather than another proved purchase', () => {
    const result = parseStructuredRows([
      'Date||Description||Amount',
      '02/10/2025||Merchant||100.00',
      '||Reference continuation||',
    ].join('\n'));
    expect(result?.rows).toHaveLength(2);
    expect(result?.rows[1].cells).toEqual({ date: '', description: 'Reference continuation', amount: '' });
  });

  it('retains the captured omission candidates without deciding their coverage', () => {
    const result = parseStructuredRows([
      'Date||Description||Amount',
      '04/07/2025||Global Value_Cash Back (Ref# ST251860084000011436093)||117.30 Cr',
      '19/10/2025 20:58||STAR BAZAARBANGALORE||518.00',
    ].join('\n'));
    // Source values are captured; combining the dates into one simplified table is synthetic.
    expect(result?.rows.map(row => parseCellAmount(row.cells.amount))).toEqual([117.3, 518]);
  });
});

describe('parseStructuredRows — delimiter detection', () => {
  it('detects double-pipe delimiter', () => {
    const text = [
      'Date||Description||Debit||Credit||Balance',
      '01/01/2024||AMAZON PURCHASE||1299.00||||48701.00',
      '15/01/2024||SALARY CREDIT||||50000.00||98701.00',
    ].join('\n');

    const result = parseStructuredRows(text);
    expect(result).not.toBeNull();
    expect(result!.delimiter).toBe('||');
    expect(result!.headers).toEqual(['date', 'description', 'debit', 'credit', 'balance']);
    expect(result!.rows).toHaveLength(2);
  });

  it('detects comma delimiter via papaparse', () => {
    const text = [
      'Date,Description,Debit,Credit,Balance',
      '01/01/2024,AMAZON PURCHASE,1299.00,,48701.00',
      '15/01/2024,SALARY CREDIT,,50000.00,98701.00',
    ].join('\n');

    const result = parseStructuredRows(text);
    expect(result).not.toBeNull();
    expect(result!.delimiter).toBe(',');
    expect(result!.headers).toEqual(['date', 'description', 'debit', 'credit', 'balance']);
    expect(result!.rows).toHaveLength(2);
  });

  it('detects tab delimiter', () => {
    const text = [
      'Date\tDescription\tDebit\tCredit\tBalance',
      '01/01/2024\tAMAZON PURCHASE\t1299.00\t\t48701.00',
      '15/01/2024\tSALARY CREDIT\t\t50000.00\t98701.00',
    ].join('\n');

    const result = parseStructuredRows(text);
    expect(result).not.toBeNull();
    expect(result!.delimiter).toBe('\t');
  });

  it('returns null when no consistent delimiter found', () => {
    const text = 'This is just free-form text\nwithout any columns\nor structure at all';

    const result = parseStructuredRows(text);
    expect(result).toBeNull();
  });

  it('returns null when no data rows (header only)', () => {
    const text = 'Date||Description||Debit||Credit||Balance';

    const result = parseStructuredRows(text);
    expect(result).toBeNull();
  });

  it('parses single data row after header', () => {
    const text = [
      'Date||Description||Debit||Credit||Balance',
      '01/01/2024||AMAZON PURCHASE||1299.00||||48701.00',
    ].join('\n');

    const result = parseStructuredRows(text);
    expect(result).not.toBeNull();
    expect(result!.rows).toHaveLength(1);
    expect(result!.rows[0].cells['debit']).toBe('1299.00');
  });

  it('detects || delimiter with only 2 lines (header + 1 data row)', () => {
    // || is unambiguous — only 1 line with || is needed for detection
    const prose = 'Some bank header text\nAccount number 12345\nPage 1 of 1';
    const table = 'Date||Particulars||Withdrawal||Deposit||Balance\n01-02-2026||Interest paid||||1.00||92.28';
    const text = prose + '\n' + table;

    const result = parseStructuredRows(text);
    expect(result).not.toBeNull();
    expect(result!.delimiter).toBe('||');
    expect(result!.rows).toHaveLength(1);
  });
});

describe('parseStructuredRows — column normalization', () => {
  it('preserves compound amount labels, empty cells, and cells without headers', () => {
    const result = parseStructuredRows([
      'Date||Description||Foreign Amount||Billed Amount||',
      '09/07/2025||Purchase||$40.72||3,504.27||||12345',
    ].join('\n'));
    const row = result?.rows[0];
    expect(row?.cells.amount).toBe('3,504.27');
    expect(row?.cells['foreign amount']).toBe('$40.72');
    expect(row?.positionalCells).toEqual([
      { header: 'Date', value: '09/07/2025' },
      { header: 'Description', value: 'Purchase' },
      { header: 'Foreign Amount', value: '$40.72' },
      { header: 'Billed Amount', value: '3,504.27' },
      { header: '', value: '' },
      { header: undefined, value: '12345' },
    ]);
  });

  it('keeps duplicate amount cells without choosing a winner and uses the next table header', () => {
    const result = parseStructuredRows([
      'Date||Description||Amount||Amount',
      '09/07/2025||Purchase||40.72||3504.27',
      'Date||Description||Debit||Credit',
      '10/07/2025||Refund||||3504.27',
    ].join('\n'));
    expect(result?.rows[0].cells.amount).toBeUndefined();
    expect(result?.rows[0].positionalCells.slice(2)).toEqual([
      { header: 'Amount', value: '40.72' },
      { header: 'Amount', value: '3504.27' },
    ]);
    expect(result?.rows[1].cells.credit).toBe('3504.27');
    expect(result?.rows[1].positionalCells[2]).toEqual({ header: 'Debit', value: '' });
  });
  it('normalizes "Txn Date" to "date"', () => {
    const text = 'Txn Date||Description||Debit||Credit||Balance\n01/01/2024||AMAZON||100||||900\n02/01/2024||FLIPKART||200||||700';
    const result = parseStructuredRows(text);
    expect(result).not.toBeNull();
    expect(result!.headers[0]).toBe('date');
  });

  it('normalizes "Narration" to "description"', () => {
    const text = 'Date||Narration||Debit||Credit||Balance\n01/01/2024||AMAZON||100||||900\n02/01/2024||FLIPKART||200||||700';
    const result = parseStructuredRows(text);
    expect(result).not.toBeNull();
    expect(result!.headers).toContain('description');
  });

  it('normalizes "Particulars" to "description" and "Withdrawal" to "debit"', () => {
    const text = 'Date||Particulars||Withdrawal||Deposit||Balance\n01/01/2024||AMAZON||100||||900\n02/01/2024||FLIPKART||200||||700';
    const result = parseStructuredRows(text);
    expect(result).not.toBeNull();
    expect(result!.headers).toContain('description');
    expect(result!.headers).toContain('debit');
    expect(result!.headers).toContain('credit');
  });

  it('preserves unrecognized column names as-is (lowercased)', () => {
    const text = 'Date||Description||Ref No||Debit||Credit||Balance\n01/01/2024||AMAZON||REF123||100||||900\n02/01/2024||FLIPKART||REF456||200||||700';
    const result = parseStructuredRows(text);
    expect(result).not.toBeNull();
    expect(result!.headers).toContain('ref');
    expect(result!.rows[0].cells['ref']).toBe('REF123');
  });
});

describe('parseStructuredRows — CSV with quoted fields', () => {
  it('handles commas inside quoted amount fields', () => {
    const text = [
      'Date,Description,Debit,Credit,Balance',
      '01/01/2024,AMAZON PURCHASE,"2,424.58",,48701.00',
      '15/01/2024,SALARY CREDIT,,"50,000.00",98701.00',
    ].join('\n');

    const result = parseStructuredRows(text);
    expect(result).not.toBeNull();
    expect(result!.rows[0].cells['debit']).toBe('2,424.58');
    expect(result!.rows[1].cells['credit']).toBe('50,000.00');
  });

  it('handles quoted description with commas', () => {
    const text = [
      'Date,Description,Amount,Balance',
      '01/01/2024,"AMAZON INDIA, MUMBAI",1299.00,48701.00',
      '02/01/2024,"FLIPKART, BANGALORE",500.00,48201.00',
    ].join('\n');

    const result = parseStructuredRows(text);
    expect(result).not.toBeNull();
    expect(result!.rows[0].cells['description']).toBe('AMAZON INDIA, MUMBAI');
  });
});

describe('parseStructuredRows — page break handling', () => {
  it('skips page break markers', () => {
    const text = [
      'Date||Description||Debit||Credit||Balance',
      '01/01/2024||AMAZON||100||||900',
      '--- PAGE BREAK ---',
      '--- PAGE BREAK ---',
      '05/01/2024||FLIPKART||200||||700',
    ].join('\n');

    const result = parseStructuredRows(text);
    expect(result).not.toBeNull();
    expect(result!.rows).toHaveLength(2);
  });
});

describe('parseCellAmount', () => {
  it('parses plain decimal', () => {
    expect(parseCellAmount('1299.00')).toBe(1299.00);
  });

  it('parses comma-separated amount', () => {
    expect(parseCellAmount('2,424.58')).toBe(2424.58);
  });

  it('parses amount with + prefix (credit)', () => {
    expect(parseCellAmount('+430.00')).toBe(430.00);
  });

  it('parses amount with + and space prefix', () => {
    expect(parseCellAmount('+ 430.00')).toBe(430.00);
  });

  it('parses amount with Cr suffix', () => {
    expect(parseCellAmount('220.00Cr')).toBe(220.00);
  });

  it('parses amount with Cr suffix and space', () => {
    expect(parseCellAmount('220.00 Cr')).toBe(220.00);
  });

  it('parses Indian lakh format', () => {
    expect(parseCellAmount('1,35,000.00')).toBe(135000.00);
  });

  it('returns NaN for empty string', () => {
    expect(parseCellAmount('')).toBeNaN();
  });

  it('returns NaN for whitespace-only string', () => {
    expect(parseCellAmount('   ')).toBeNaN();
  });
});

describe('determineTypeFromColumns', () => {
  it('returns debit when amount is in debit column', () => {
    const cells = { debit: '1299.00', credit: '', amount: '', balance: '48701.00' };
    expect(determineTypeFromColumns(cells, 1299.00)).toBe('debit');
  });

  it('returns credit when amount is in credit column', () => {
    const cells = { debit: '', credit: '50000.00', amount: '', balance: '98701.00' };
    expect(determineTypeFromColumns(cells, 50000.00)).toBe('credit');
  });

  it('returns credit when amount has + prefix in single amount column', () => {
    const cells = { debit: '', credit: '', amount: '+430.00', balance: '1000.00' };
    expect(determineTypeFromColumns(cells, 430.00)).toBe('credit');
  });

  it('returns credit when amount has Cr suffix in single amount column', () => {
    const cells = { debit: '', credit: '', amount: '220.00 Cr', balance: '1000.00' };
    expect(determineTypeFromColumns(cells, 220.00)).toBe('credit');
  });

  it('does not infer a debit from a plain number in single amount column', () => {
    const cells = { debit: '', credit: '', amount: '1299.00', balance: '48701.00' };
    expect(determineTypeFromColumns(cells, 1299.00)).toBeNull();
  });

  it('reports conflicting monetary columns', () => {
    const cells = { debit: '100.00', credit: '100.00', amount: '', balance: '1000.00' };
    expect(determineTypeFromColumns(cells, 100.00)).toBe('conflict');
  });

  it('returns null when no columns match the amount', () => {
    const cells = { debit: '999.00', credit: '', amount: '', balance: '1000.00' };
    expect(determineTypeFromColumns(cells, 100.00)).toBeNull();
  });
});
