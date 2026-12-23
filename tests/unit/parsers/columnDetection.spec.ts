import { describe, it, expect } from 'vitest';
import {
  detectColumns,
  resolveAmount,
} from '@/lib/parsers/columnDetection';
import type { ColumnMapping } from '@/lib/parsers/columnDetection';
import { TransactionType } from '@/types';

describe('header normalization through the production mapper', () => {
  it.each(['DATE', ' date ', ' Date (DD/MM) ', 'Transaction Date'])('recognizes %s', header => {
    expect(detectColumns([header]).dateCol).toBe(header);
  });
  it.each(['Amount (₹)', 'Amount 1', 'AMOUNT'])('preserves the supplied heading %s', header => {
    expect(detectColumns([header]).amountCol).toBe(header);
  });
  it.each(['credit', 'CREDIT', 'Credit Amount', 'cr'])('recognizes %s as credit', header => {
    expect(detectColumns([header]).creditCol).toBe(header);
  });
  it.each(['withdrawal amount', 'dr', 'Debit'])('recognizes %s as debit', header => {
    expect(detectColumns([header]).debitCol).toBe(header);
  });
  it.each(['cr/dr', 'dr/cr'])('recognizes %s as a single indicator', header => {
    expect(detectColumns([header])).toMatchObject({ typeCol: header, debitCol: null, creditCol: null });
  });
  it.each(['description', 'order', 'android', 'balance', ''])('ignores false direction matches in "%s"', header => {
    expect(detectColumns([header])).toMatchObject({ debitCol: null, creditCol: null });
  });
});

it('keeps the first date when several date headings exist', () => {
  expect(detectColumns(['Date', 'Txn Date']).dateCol).toBe('Date');
});

describe('detectColumns', () => {
  it('maps standard bank headers', () => {
    const result = detectColumns(['Date', 'Description', 'Debit', 'Credit', 'Balance']);
    expect(result).toEqual<ColumnMapping>({
      dateCol: 'Date',
      descriptionCols: ['Description'],
      amountCol: null,
      debitCol: 'Debit',
      creditCol: 'Credit',
      typeCol: null,
      balanceCol: 'Balance',
    });
  });

  it('maps alternate header names (Narration, Withdrawal, Deposit)', () => {
    const result = detectColumns(['Txn Date', 'Narration', 'Withdrawal', 'Deposit', 'Running Balance']);
    expect(result.dateCol).toBe('Txn Date');
    expect(result.descriptionCols).toEqual(['Narration']);
    expect(result.debitCol).toBe('Withdrawal');
    expect(result.creditCol).toBe('Deposit');
    expect(result.balanceCol).toBe('Running Balance');
  });

  it('maps amount-only headers (no debit/credit split)', () => {
    const result = detectColumns(['Date', 'Description', 'Amount']);
    expect(result).toEqual<ColumnMapping>({
      dateCol: 'Date',
      descriptionCols: ['Description'],
      amountCol: 'Amount',
      debitCol: null,
      creditCol: null,
      typeCol: null,
      balanceCol: null,
    });
  });

  it('maps headers with a type column', () => {
    const result = detectColumns(['Date', 'Details', 'Amount', 'Type']);
    expect(result.dateCol).toBe('Date');
    expect(result.amountCol).toBe('Amount');
    expect(result.typeCol).toBe('Type');
  });

  it('collects multiple description columns', () => {
    const result = detectColumns(['Date', 'Description', 'Details', 'Amount']);
    expect(result.descriptionCols).toEqual(['Description', 'Details']);
  });

  it('falls back to first unrecognized header as description', () => {
    const result = detectColumns(['Date', 'Something', 'Amount']);
    expect(result.descriptionCols).toEqual(['Something']);
  });

  it('leaves descriptionCols empty when all headers assigned to known roles', () => {
    const result = detectColumns(['Date', 'Amount']);
    expect(result.descriptionCols).toEqual([]);
  });

  it('returns null dateCol when no date header present', () => {
    const result = detectColumns(['Description', 'Debit', 'Credit']);
    expect(result.dateCol).toBeNull();
    expect(result.debitCol).toBe('Debit');
    expect(result.creditCol).toBe('Credit');
  });

  it('returns all nulls for empty input', () => {
    expect(detectColumns([])).toEqual<ColumnMapping>({
      dateCol: null,
      descriptionCols: [],
      amountCol: null,
      debitCol: null,
      creditCol: null,
      typeCol: null,
      balanceCol: null,
    });
  });
});

describe('resolveAmount', () => {
  const rawRow = { Debit: '500', Credit: '', Amount: '500', Type: '' };

  it.each([[100, 20], [100, 100], [-100, 20], [100, -20], [-100, -20]])(
    'rejects nonzero Debit %s and Credit %s without netting or selecting a side', (debit, credit) => {
      const row = { Withdrawal: String(debit), Deposit: String(credit), Amount: '80', Type: 'debit' };
      const result = resolveAmount({ debit, credit, amount: 80, typeValue: 'debit',
        mapping: { dateCol: null, descriptionCols: [], amountCol: 'Amount', debitCol: 'Withdrawal', creditCol: 'Deposit', typeCol: 'Type', balanceCol: null },
        rowIndex: 7, rawRow: row });
      expect(result).toEqual({ ok: false, error: { rowIndex: 7, rawRow: row,
        errorMessage: 'Row 7: both "Withdrawal" and "Deposit" contain nonzero amounts. FinSight cannot determine whether this is a debit or a credit.' } });
    });

  it.each([[100, 0, 'debit', 100], [0, 200, 'credit', 200], [-100, 0, 'debit', 100],
    [0, -200, 'credit', 200], [100, null, 'debit', 100], [null, 200, 'credit', 200]] as const)(
    'retains one-sided Debit %s and Credit %s', (debit, credit, type, amount) => {
      const result = resolveAmount({ debit, credit, amount: null, typeValue: '',
        mapping: { dateCol: null, descriptionCols: [], amountCol: null, debitCol: 'Debit', creditCol: 'Credit', typeCol: null, balanceCol: null },
        rowIndex: 0, rawRow: { Debit: debit, Credit: credit } });
      expect(result).toEqual({ ok: true, type, amount });
    });

  it('returns debit when debit column has value and credit is empty', () => {
    const result = resolveAmount({
      debit: 500,
      credit: null,
      amount: null,
      typeValue: '',
      mapping: { dateCol: null, descriptionCols: [], amountCol: null, debitCol: 'Debit', creditCol: 'Credit', typeCol: null, balanceCol: null },
      rowIndex: 0,
      rawRow,
    });
    expect(result).toEqual({ ok: true, amount: 500, type: TransactionType.Debit });
  });

  it('returns credit when credit column has value and debit is empty', () => {
    const result = resolveAmount({
      debit: null,
      credit: 300,
      amount: null,
      typeValue: '',
      mapping: { dateCol: null, descriptionCols: [], amountCol: null, debitCol: 'Debit', creditCol: 'Credit', typeCol: null, balanceCol: null },
      rowIndex: 0,
      rawRow,
    });
    expect(result).toEqual({ ok: true, amount: 300, type: TransactionType.Credit });
  });

  it('returns error when both debit and credit are null or zero', () => {
    const result = resolveAmount({
      debit: null,
      credit: 0,
      amount: null,
      typeValue: '',
      mapping: { dateCol: null, descriptionCols: [], amountCol: null, debitCol: 'Debit', creditCol: 'Credit', typeCol: null, balanceCol: null },
      rowIndex: 3,
      rawRow,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.rowIndex).toBe(3);
      expect(result.error.errorMessage).toContain('Neither "Debit" nor "Credit" contains a transaction amount.');
    }
  });

  it('returns debit when amount column + type column says "debit"', () => {
    const result = resolveAmount({
      debit: null,
      credit: null,
      amount: 250,
      typeValue: 'Debit',
      mapping: { dateCol: null, descriptionCols: [], amountCol: 'Amount', debitCol: null, creditCol: null, typeCol: 'Type', balanceCol: null },
      rowIndex: 0,
      rawRow,
    });
    expect(result).toEqual({ ok: true, amount: 250, type: TransactionType.Debit });
  });

  it('recognizes "dr", "withdrawal", "expense" as debit type values', () => {
    for (const val of ['dr', 'Withdrawal', 'EXPENSE']) {
      const result = resolveAmount({
        debit: null, credit: null, amount: 100, typeValue: val,
        mapping: { dateCol: null, descriptionCols: [], amountCol: 'Amount', debitCol: null, creditCol: null, typeCol: 'Type', balanceCol: null },
        rowIndex: 0, rawRow,
      });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.type).toBe(TransactionType.Debit);
    }
  });

  it('recognizes "cr", "deposit", "income" as credit type values', () => {
    for (const val of ['cr', 'Deposit', 'INCOME']) {
      const result = resolveAmount({
        debit: null, credit: null, amount: 100, typeValue: val,
        mapping: { dateCol: null, descriptionCols: [], amountCol: 'Amount', debitCol: null, creditCol: null, typeCol: 'Type', balanceCol: null },
        rowIndex: 0, rawRow,
      });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.type).toBe(TransactionType.Credit);
    }
  });

  it('defaults positive amount to Credit when no type column value matches', () => {
    const result = resolveAmount({
      debit: null,
      credit: null,
      amount: 100,
      typeValue: '',
      mapping: { dateCol: null, descriptionCols: [], amountCol: 'Amount', debitCol: null, creditCol: null, typeCol: null, balanceCol: null },
      rowIndex: 0,
      rawRow,
    });
    expect(result).toEqual({ ok: true, amount: 100, type: TransactionType.Credit });
  });

  it('defaults negative amount to Debit when no type column value matches', () => {
    const result = resolveAmount({
      debit: null,
      credit: null,
      amount: -100,
      typeValue: '',
      mapping: { dateCol: null, descriptionCols: [], amountCol: 'Amount', debitCol: null, creditCol: null, typeCol: null, balanceCol: null },
      rowIndex: 0,
      rawRow,
    });
    expect(result).toEqual({ ok: true, amount: 100, type: TransactionType.Debit });
  });

  it('returns error when amount is null or zero', () => {
    const result = resolveAmount({
      debit: null,
      credit: null,
      amount: null,
      typeValue: '',
      mapping: { dateCol: null, descriptionCols: [], amountCol: 'Amount', debitCol: null, creditCol: null, typeCol: null, balanceCol: null },
      rowIndex: 5,
      rawRow,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.errorMessage).toContain('The "Amount" column is missing a transaction amount.');
    }
  });

  it('returns debit from sole debit column', () => {
    const result = resolveAmount({
      debit: 750,
      credit: null,
      amount: null,
      typeValue: '',
      mapping: { dateCol: null, descriptionCols: [], amountCol: null, debitCol: 'Debit', creditCol: null, typeCol: null, balanceCol: null },
      rowIndex: 0,
      rawRow,
    });
    expect(result).toEqual({ ok: true, amount: 750, type: TransactionType.Debit });
  });

  it('returns error when sole debit column is null', () => {
    const result = resolveAmount({
      debit: null,
      credit: null,
      amount: null,
      typeValue: '',
      mapping: { dateCol: null, descriptionCols: [], amountCol: null, debitCol: 'Debit', creditCol: null, typeCol: null, balanceCol: null },
      rowIndex: 7,
      rawRow,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.errorMessage).toContain('The "Debit" column is missing a transaction amount.');
    }
  });

  it('returns credit from sole credit column', () => {
    const result = resolveAmount({
      debit: null,
      credit: 1200,
      amount: null,
      typeValue: '',
      mapping: { dateCol: null, descriptionCols: [], amountCol: null, debitCol: null, creditCol: 'Credit', typeCol: null, balanceCol: null },
      rowIndex: 0,
      rawRow,
    });
    expect(result).toEqual({ ok: true, amount: 1200, type: TransactionType.Credit });
  });

  it('returns error when sole credit column is zero', () => {
    const result = resolveAmount({
      debit: null,
      credit: 0,
      amount: null,
      typeValue: '',
      mapping: { dateCol: null, descriptionCols: [], amountCol: null, debitCol: null, creditCol: 'Credit', typeCol: null, balanceCol: null },
      rowIndex: 9,
      rawRow,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.errorMessage).toContain('The "Credit" column is missing a transaction amount.');
    }
  });

  it('returns error when no amount columns exist at all', () => {
    const result = resolveAmount({
      debit: null,
      credit: null,
      amount: null,
      typeValue: '',
      mapping: { dateCol: null, descriptionCols: [], amountCol: null, debitCol: null, creditCol: null, typeCol: null, balanceCol: null },
      rowIndex: 10,
      rawRow,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.errorMessage).toContain('no amount columns available');
    }
  });

  it('normalizes amount with Math.abs', () => {
    const result = resolveAmount({
      debit: -500,
      credit: null,
      amount: null,
      typeValue: '',
      mapping: { dateCol: null, descriptionCols: [], amountCol: null, debitCol: 'Debit', creditCol: 'Credit', typeCol: null, balanceCol: null },
      rowIndex: 0,
      rawRow,
    });
    expect(result).toEqual({ ok: true, amount: 500, type: TransactionType.Debit });
  });
});
