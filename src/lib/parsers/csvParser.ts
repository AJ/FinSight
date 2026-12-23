import Papa from "papaparse";
import { SourceType, type Currency } from '@/types';
import type { StatementType } from '@/types/creditCard';
import type { ExtractionBundle, ParsingError } from './contracts';
import { debugLog, debugWarn } from '@/lib/utils/debug';
import { detectColumns } from './columnDetection';
import { readTabularStatement } from './tabularStatement';

export async function parseCSV(file: File, options: { statementType?: StatementType; defaultCurrency: Currency }): Promise<ExtractionBundle> {
  const statementType = options?.statementType ?? null;
  const sourceType = statementType === 'credit_card' ? SourceType.CreditCard : SourceType.Bank;
  const rawText = await file.text();

  return new Promise((resolve, reject) => {
    Papa.parse<Record<string, string>>(rawText, {
      header: true,
      skipEmptyLines: 'greedy',
      transformHeader: (h: string) => h.trim(),
      complete: (results: Papa.ParseResult<Record<string, string>>) => {
        try {
          const headers = results.meta.fields || [];
          const rows = results.data;

          if (rows.length === 0) {
            throw new Error("CSV file is empty or has no data rows.");
          }

          const parsingErrors: ParsingError[] = [];

          if (results.errors.length > 0) {
            results.errors.forEach((err) => {
              // Field counts are checked after Papa Parse removes the header and
              // blank records. Quote errors refer to the earlier tokenization pass.
              const dataRowIndex = err.type === 'FieldMismatch' ? err.row : undefined;
              const error: ParsingError = {
                rowIndex: dataRowIndex ?? -1,
                rawRow: { error: err.message },
                errorMessage: err.message,
                location: dataRowIndex === undefined ? 'CSV structure' : `CSV data record ${dataRowIndex + 1}`,
              };
              parsingErrors.push(error);
            });
            debugWarn({ file: 'lib/parsers/csvParser.ts', method: 'complete' }, 'csvParser', `Found ${results.errors.length} parsing errors in PapaParse results`);
          }

          const mapping = detectColumns(headers);
          if (!mapping.dateCol) {
            throw new Error(
              "Could not find a date column. Headers found: " + headers.join(", "),
            );
          }
          if (!mapping.amountCol && !mapping.debitCol && !mapping.creditCol) {
            throw new Error(
              "Could not find amount/debit/credit columns. Headers found: " + headers.join(", "),
            );
          }

          debugLog({ file: 'lib/parsers/csvParser.ts', method: 'complete', sensitive: true }, 'csvParser', 'Column mapping:', mapping);

          const result = readTabularStatement({
            rows, mapping, sourceType, defaultCurrency: options.defaultCurrency, errors: parsingErrors,
            location: (_, index) => `CSV data record ${index + 1}`,
          });
          debugLog({ file: 'lib/parsers/csvParser.ts', method: 'complete' }, 'CSV parsed', {
            records: rows.length, transactions: result.transactions.length, issues: result.parsingErrors.length,
          });
          resolve({
            ...result,
            format: 'csv',
            fileName: file.name,
            parseDate: new Date(),
            statementType,
            statementSummary: null,
            verificationInputs: undefined,
            errors: [],
            rawText,
          });
        } catch (error) {
          reject(error);
        }
      },
    });
  });
}
