import { v4 as uuidv4 } from 'uuid';
import { Category, Transaction, type Currency, type SourceType } from '@/types';
import type { ParsingError } from './contracts';
import { type ColumnMapping, resolveAmount } from './columnDetection';
import { type CurrencyMark, getCurrencyByCode, tabularCurrencyMarks } from './currencyDetector';
import { excelSerialToDate, identifyStatementDateOrder, parseStatementDate } from './dateParser';
import { parseTabularAmounts } from './tabularAmounts';
import { balanceSummary, isBlankOrRepeatedHeader, isExplicitZeroMovement } from './tabularRowPolicy';

type Row = Record<string, unknown>;
interface Input {
  rows: Row[];
  mapping: ColumnMapping;
  sourceType: SourceType;
  defaultCurrency: Currency;
  date1904?: boolean;
  errors?: ParsingError[];
  location: (row: Row, index: number) => string;
  inspectCells?: (row: Row, marks: CurrencyMark[]) => string | undefined;
}


/** A statement has one billed currency. A shared sign narrows the possible
 * codes without deciding between them before later rows are examined. */
function billedCurrency(marks: CurrencyMark[], fallback: Currency): Currency {
  if (!marks.length) return fallback;
  let possible = marks[0].codes;
  for (const mark of marks) {
    if (possible !== mark.codes) possible = possible.filter(code => mark.codes.includes(code));
    if (!possible.length) {
      throw new Error('Conflicting billed currencies: ' + [...new Set(marks.map(item => item.text))].join(', ') +
        '. Check the amount and currency columns or import each billed currency separately.');
    }
  }
  if (possible.includes(fallback.code)) return fallback;
  const code = possible.length === 1 ? possible[0]
    : marks.some(mark => mark.text === '$') ? 'USD'
    : marks.some(mark => /^[¥￥]$/.test(mark.text)) ? 'JPY' : undefined;
  if (!code || !possible.includes(code)) {
    throw new Error('Ambiguous billed currency. Add the three-letter currency code to the amount heading.');
  }
  return getCurrencyByCode(code)!;
}

function warningsFor(errors: ParsingError[]) {
  if (!errors.length) return [];
  const records = new Set(errors.filter(error => error.rowIndex >= 0).map(error => error.rowIndex));
  const summary = [
    ...(records.size ? [records.size + ' row(s) failed to parse.'] : []),
    ...(errors.some(error => error.rowIndex < 0) ? ['The file structure has errors.'] : []),
  ];
  return [summary.join(' ') + ' See Review for details and correct the source file before importing again.'];
}

export function readTabularStatement(input: Input) {
  const { mapping, rows, sourceType } = input;
  const dateColumn = mapping.dateCol!;
  function* dateCells() {
    for (const row of rows) {
      const raw = row[dateColumn];
      if (typeof raw === 'string') yield raw;
    }
  }
  const evidence = identifyStatementDateOrder(dateCells());
  const errors = [...(input.errors ?? [])];
  const marks = [mapping.amountCol, mapping.creditCol, mapping.debitCol]
    .flatMap(column => column ? tabularCurrencyMarks(column) : []);
  const postings: { row: Row; date: Date; description: string; amount: number; type: Transaction['type']; balance?: number }[] = [];

  rows.forEach((row, index) => {
    if (isBlankOrRepeatedHeader(row, mapping)) return;
    const fail = (message: string) => {
      errors.push({ rowIndex: index, rawRow: row, location: input.location(row, index), errorMessage: message });
    };
    const rowMarks: CurrencyMark[] = [];
    const cellError = input.inspectCells?.(row, rowMarks);
    if (cellError) return fail(cellError);
    const monetary = parseTabularAmounts(row, mapping, rowMarks);
    if (!monetary.ok) return fail(monetary.errorMessage);
    const summary = balanceSummary(row, mapping, monetary.values);
    if (summary === 'skip') return;
    if (summary === 'conflict') return fail('The balance description has conflicting amount and balance values.');

    const raw = row[dateColumn];
    const { date, conflict } = typeof raw === 'number'
      ? { date: excelSerialToDate(raw, input.date1904), conflict: false }
      : parseStatementDate(String(raw ?? ''), evidence);
    if (!date) return fail('unparseable date "' + String(raw ?? '') + '"');
    if (isExplicitZeroMovement(monetary.values)) return;
    if (conflict) {
      return fail('The file uses both day-first and month-first dates. Write "' + raw + '" as YYYY-MM-DD.');
    }
    const typeValue = mapping.typeCol ? String(row[mapping.typeCol] ?? '') : '';
    const result = resolveAmount({ ...monetary.values, typeValue, mapping, rowIndex: index, rawRow: row, sourceType });
    if (!result.ok) return fail(result.error.errorMessage);
    for (const column of mapping.currencyCols ?? []) {
      const value = String(row[column] ?? '').trim();
      if (!value) continue;
      const codes = tabularCurrencyMarks(value);
      if (codes.length !== 1 || codes[0].text.length !== value.length) return fail('Unrecognized currency "' + value + '" in ' + column + '.');
      rowMarks.push(...codes);
    }
    marks.push(...rowMarks);
    const description = mapping.descriptionCols.map(col => String(row[col] ?? '').trim()).filter(Boolean).join(' — ');
    postings.push({ row, date, description: description || 'Transaction', amount: result.amount,
      type: result.type, balance: monetary.values.balance ?? undefined });
  });

  const currency = billedCurrency(marks, input.defaultCurrency);
  // Classification owns the subtype. There is no model extraction confidence
  // for a structured file. Preserve the original row and verification score.
  const transactions = postings.map(({ row, date, description, amount, type, balance }) =>
    new Transaction(uuidv4(), date, description, amount, type, Category.fromId('other')!,
      balance, undefined, JSON.stringify(row), undefined, undefined, sourceType,
      undefined, undefined, undefined, undefined, currency, undefined, undefined, false,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, 1.0));
  return { transactions, currency, parsingErrors: errors, warnings: warningsFor(errors) };
}
