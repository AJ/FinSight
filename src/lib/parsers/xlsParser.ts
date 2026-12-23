import * as XLSX from "xlsx";
import { type Transaction, type Currency, SourceType } from '@/types';
import type { StatementType } from '@/types/creditCard';
import type { ExtractionBundle, ParsingError } from './contracts';
import { debugLog, debugError } from '@/lib/utils/debug';
import { detectColumns } from './columnDetection';
import { readTabularStatement } from './tabularStatement';
import { tabularCurrencyMarks } from './currencyDetector';

export async function parseXLS(file: File, options: { statementType?: StatementType; defaultCurrency: Currency }): Promise<ExtractionBundle> {
  const statementType = options?.statementType ?? null;
  const sourceType = statementType === 'credit_card' ? SourceType.CreditCard : SourceType.Bank;
  let workbook: XLSX.WorkBook;
  try {
    const arrayBuffer = await file.arrayBuffer();
    workbook = XLSX.read(arrayBuffer, {
      type: 'array',
      cellFormula: true,
      cellHTML: false,
      cellStyles: false,
      cellNF: false,
      sheetStubs: true,
    });

  } catch (error) {
    debugError({ file: 'lib/parsers/xlsParser.ts', method: 'parseXLS', sensitive: true }, 'Error parsing XLS/XLSX:', error);
    throw new Error('Failed to parse Excel file');
  }

  // Until worksheet selection is supported, never silently choose one or merge
  // sheets. Count empty/hidden sheets too: their relevance is not ours to infer.
  if (workbook.SheetNames.length > 1) {
    throw new Error('This workbook contains multiple worksheets. Save the worksheet you want to import as a separate Excel or CSV file, then import it.');
  }
  const sheetName = workbook.SheetNames[0];
  const worksheet = sheetName === undefined ? undefined : workbook.Sheets[sheetName];
  if (!worksheet) throw new Error('This workbook contains no readable worksheet.');

  const date1904 = workbook.Workbook?.WBProps?.date1904 === true;
  const result = parseSheet(worksheet, sourceType, options.defaultCurrency, date1904);
  const csv = XLSX.utils.sheet_to_csv(worksheet);
  return {
    transactions: result.transactions,
    currency: result.currency,
    format: file.name.toLowerCase().endsWith('.xls') ? 'xls' : 'xlsx',
    fileName: file.name,
    parseDate: new Date(),
    statementType,
    statementSummary: null,
    verificationInputs: undefined,
    warnings: result.warnings,
    errors: [],
    parsingErrors: result.parsingErrors,
    rawText: `Sheet: ${sheetName}\n${csv}\n\n`,
  };
}

function parseSheet(ws: XLSX.WorkSheet, sourceType: SourceType, defaultCurrency: Currency, date1904: boolean): {
  transactions: Transaction[];
  currency: Currency | null;
  parsingErrors: ParsingError[];
  warnings: string[];
} {
  const rawRows: Record<string, unknown>[] = XLSX.utils.sheet_to_json(ws, {
    defval: '',
  });
  if (rawRows.length === 0) return { transactions: [], currency: null, parsingErrors: [], warnings: [] };

  // Derive the schema from the actual headings. A formula without a cached
  // result can cause SheetJS to omit even the key from the first data row.
  const range = XLSX.utils.decode_range(ws['!ref']!);
  const headers = XLSX.utils.sheet_to_json<string[]>(ws, {
    header: 1, raw: false, range: { s: range.s, e: { r: range.s.r, c: range.e.c } }, defval: '',
  })[0] ?? [];
  const mapping = detectColumns(headers);

  if (!mapping.dateCol || (!mapping.amountCol && !mapping.debitCol && !mapping.creditCol)) {
    return { transactions: [], currency: null, parsingErrors: [{ rowIndex: -1, rawRow: {},
      location: 'Worksheet header', errorMessage: 'Could not find both date and amount/debit/credit columns.' }], warnings: [] };
  }

  // sheet_to_json turns error cells into blanks and returns raw numbers
  // without display currencies. Inspect the original mapped cells as well.
  // Use physical column positions, including blank columns and offset ranges.
  const positions = new Map(headers.map((header, index) => [header, range.s.c + index]));
  const billed = [mapping.amountCol, mapping.debitCol, mapping.creditCol];
  const columns = [...billed, mapping.balanceCol, mapping.typeCol, ...(mapping.currencyCols ?? []),
    ...(mapping.otherAmounts ?? [])];
  const result = readTabularStatement({
    rows: rawRows, mapping, sourceType, defaultCurrency, date1904,
    location: (row, index) => typeof row.__rowNum__ === 'number'
      ? `Worksheet row ${row.__rowNum__ + 1}` : `Excel data record ${index + 1}`,
    inspectCells(row, marks) {
      if (typeof row.__rowNum__ !== 'number') return;
      for (const column of columns) {
        if (!column) continue;
        const c = positions.get(column);
        if (c === undefined) continue;
        const cell: XLSX.CellObject | undefined = ws[XLSX.utils.encode_cell({ c, r: row.__rowNum__ })];
        if (!cell) continue;
        if (cell.t === 'e') return `The ${column} column contains an Excel error (${cell.w ?? cell.v}).`;
        if (cell.f && (cell.v == null || cell.t === 'z' || cell.v === '')) {
          return `The ${column} formula has no saved result. Recalculate and save the workbook before importing.`;
        }
        if (cell.t === 'n' && billed.includes(column) && cell.w) {
          marks.push(...tabularCurrencyMarks(cell.w));
        }
      }
    },
  });
  debugLog({ file: 'lib/parsers/xlsParser.ts', method: 'parseSheet' }, 'Excel parsed', {
    records: rawRows.length, transactions: result.transactions.length, issues: result.parsingErrors.length,
  });
  return result;
}
