import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as XLSX from 'xlsx';
import { runPreReviewPipeline } from '@/lib/pipelines/preReviewPipeline';
import { finalizeReviewImport } from '@/lib/pipelines/postReviewPipeline';
import { reviewSessionRepository } from '@/lib/review/reviewSessionRepository';
import { getExtractionFailures } from '@/lib/review/extractionFailures';
import { parseCSV } from '@/lib/parsers/csvParser';
import { parseXLS } from '@/lib/parsers/xlsParser';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { useMerchantRuleStore } from '@/lib/store/merchantRuleStore';
import { CategorizedBy } from '@/types';
import { makeCsvFile } from '../factories';

const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const header = 'Date,Description,Amount';
const good = '2025-01-01,Coffee Shop,-100';

function excelFile(rows: unknown[][], extension: 'xls' | 'xlsx' = 'xlsx'): File {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Transactions');
  const bytes: ArrayBuffer = XLSX.write(workbook, { type: 'array', bookType: extension === 'xls' ? 'biff8' : 'xlsx' });
  const file = new File([bytes], `statement.${extension}`);
  Object.defineProperty(file, 'arrayBuffer', { value: async () => bytes });
  return file;
}

const cases = [
  { name: 'CSV contradictory zero columns', file: () => makeCsvFile('Date,Description,Amount,Debit,Credit\n2025-01-01,Food,-100,100,0\n2025-01-02,Market,-500,0,0'), location: 'CSV data record 2' },
  { name: 'CSV invalid date', file: () => makeCsvFile(`${header}\n${good}\nnot-a-date,Bad,-200`), location: 'CSV data record 2' },
  { name: 'CSV missing amount', file: () => makeCsvFile(`${header}\n${good}\n2025-01-02,Bad,`), location: 'CSV data record 2' },
  { name: 'CSV malformed amount', file: () => makeCsvFile(`${header}\n${good}\n2025-01-02,Bad,12.34.56`), location: 'CSV data record 2' },
  { name: 'CSV scientific text', file: () => makeCsvFile(`${header}\n${good}\n2025-01-02,Bad,1e3`), location: 'CSV data record 2' },
  { name: 'CSV overflowing amount', file: () => makeCsvFile(`${header}\n${good}\n2025-01-02,Bad,${'9'.repeat(400)}`), location: 'CSV data record 2' },
  { name: 'CSV overflowing balance', file: () => makeCsvFile(`${header},Balance\n${good},0\n2025-01-02,Bad,-200,${'9'.repeat(400)}`), location: 'CSV data record 2' },
  { name: 'CSV invalid debit beside valid credit', file: () => makeCsvFile('Date,Description,Debit,Credit\n2025-01-01,Coffee Shop,100,\n2025-01-02,Bad,abc,200'), location: 'CSV data record 2' },
  { name: 'CSV dual-populated debit and credit', file: () => makeCsvFile('Date,Description,Debit,Credit\n2025-01-01,Coffee Shop,100,\n2025-01-02,Bad,100,20'), location: 'CSV data record 2' },
  { name: 'CSV invalid balance', file: () => makeCsvFile(`${header},Balance\n${good},900\n2025-01-02,Bad,-200,12.34.56`), location: 'CSV data record 2' },
  { name: 'CSV extra fields', file: () => makeCsvFile(`${header}\n${good}\n2025-01-02,Bad,-20,extra`), location: 'CSV data record 2' },
  { name: 'CSV missing fields', file: () => makeCsvFile(`${header}\n${good}\n2025-01-02,Bad`), location: 'CSV data record 2' },
  { name: 'CSV malformed quoting', file: () => makeCsvFile(`${header}\n${good}\n2025-01-02,"Unclosed,-20`), location: 'CSV data record 2' },
  { name: 'CSV multiline record', file: () => makeCsvFile(`${header}\n${good}\n2025-01-02,"Wrapped\nDescription",abc`), location: 'CSV data record 2' },
  ...(['xls', 'xlsx'] as const).flatMap(extension => [
    { name: `${extension} dual-populated debit and credit`, file: () => excelFile([
      ['Date', 'Description', 'Debit', 'Credit'], ['2025-01-01', 'Coffee Shop', 100, ''], ['2025-01-02', 'Bad', 100, 20],
    ], extension), location: 'Worksheet row 3' },
    { name: `${extension} malformed amount`, file: () => excelFile([
      ['Date', 'Description', 'Amount'], ['2025-01-01', 'Coffee Shop', -100], ['2025-01-02', 'Bad', '12.34.56'],
    ], extension), location: 'Worksheet row 3' },
    { name: `${extension} scientific text`, file: () => excelFile([
      ['Date', 'Description', 'Amount'], ['2025-01-01', 'Coffee Shop', -100], ['2025-01-02', 'Bad', '1E3'],
    ], extension), location: 'Worksheet row 3' },
    { name: `${extension} invalid debit beside valid credit`, file: () => excelFile([
      ['Date', 'Description', 'Debit', 'Credit'], ['2025-01-01', 'Coffee Shop', 100, ''], ['2025-01-02', 'Bad', 'abc', 200],
    ], extension), location: 'Worksheet row 3' },
    { name: `${extension} invalid date`, file: () => excelFile([
      ['Date', 'Description', 'Amount'], ['2025-01-01', 'Coffee Shop', -100], ['bad-date', 'Bad', -200],
    ], extension), location: 'Worksheet row 3' },
    { name: `${extension} missing amount`, file: () => excelFile([
      ['Date', 'Description', 'Amount'], ['2025-01-01', 'Coffee Shop', -100], ['2025-01-02', 'Bad', ''],
    ], extension), location: 'Worksheet row 3' },
  ]),
];

describe('tabular failures through extraction, review refresh and finalization', () => {
  beforeEach(() => {
    sessionStorage.clear();
    useTransactionStore.setState({ transactions: [], bankSummaries: [] });
    useCreditCardStore.setState({ statements: [] });
    useMerchantRuleStore.setState({ rules: [] });
  });

  it.each(cases)('$name cannot save recovered rows even after manual classification and repeated review saves', async ({ file, location }) => {
    // Real parsers and classification fallback; no live model connection.
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Network error')));
    try {
      const session = await runPreReviewPipeline({ file: file(), defaultCurrency: INR,
        statementType: 'bank', provider: 'ollama', model: 'test-model', baseUrl: 'http://localhost:11434' });
      const failures = getExtractionFailures(session);
      expect(failures.length).toBeGreaterThan(0);
      expect(failures.some(failure => failure.location === location)).toBe(true);
      expect(session.transactions.length).toBeGreaterThan(0);
      expect(failures.every(failure => Object.keys(failure).sort().join(',') === 'location,reason')).toBe(true);
      const restored = reviewSessionRepository.load()!;
      expect(getExtractionFailures(restored)).toEqual(failures);
      const edited = restored.transactions.map(row => row.cloneWith({ category: 'dining',
        transactionSubType: 'purchase', categorizedBy: CategorizedBy.Manual, reviewReasons: [] }));
      reviewSessionRepository.save({ ...restored, transactions: edited });
      reviewSessionRepository.save({ ...reviewSessionRepository.load()!, transactions: edited.slice(0, 1) });
      expect(getExtractionFailures(reviewSessionRepository.load())).toEqual(failures);
      const dependencies = { addTransactions: vi.fn(useTransactionStore.getState().addTransactions),
        addBankSummary: vi.fn(useTransactionStore.getState().addBankSummary),
        addCreditCardStatement: vi.fn(useCreditCardStore.getState().addStatement) };
      const keys = ['transaction-storage', 'credit-card-storage', 'merchant-rule-storage'];
      const before = keys.map(key => localStorage.getItem(key));
      const stagedBefore = sessionStorage.getItem('review-session-v1');
      await expect(finalizeReviewImport(edited, dependencies)).rejects.toThrow('Extraction incomplete');
      expect(dependencies.addTransactions).not.toHaveBeenCalled();
      expect(dependencies.addBankSummary).not.toHaveBeenCalled();
      expect(dependencies.addCreditCardStatement).not.toHaveBeenCalled();
      expect(keys.map(key => localStorage.getItem(key))).toEqual(before);
      expect(useTransactionStore.getState().transactions).toEqual([]);
      expect(useCreditCardStore.getState().statements).toEqual([]);
      expect(useMerchantRuleStore.getState().rules).toEqual([]);
      expect(sessionStorage.getItem('review-session-v1')).toBe(stagedBefore);
    } finally { vi.unstubAllGlobals(); }
  });

  it('stages a completely failed extraction with diagnostics instead of losing them', async () => {
    const result = await runPreReviewPipeline({ file: makeCsvFile(`${header}\ninvalid,Bad,100`), defaultCurrency: INR,
      statementType: 'bank', provider: 'ollama', baseUrl: 'http://localhost:11434' });
    expect(result.transactions).toEqual([]);
    expect(getExtractionFailures(reviewSessionRepository.load())).toEqual([
      { location: 'CSV data record 1', reason: 'unparseable date "invalid"' },
    ]);
  });

  it('blocks an older staged tabular review whose warning is the only surviving failure evidence', async () => {
    const session = { transactions: [], currency: INR, format: 'csv' as const, statementType: 'bank' as const,
      fileName: 'older.csv', parseDate: new Date(), warnings: ['2 row(s) failed to parse. Check debug logs for details.'] };
    reviewSessionRepository.save(session);
    const addTransactions = vi.fn();
    await expect(finalizeReviewImport([], { addTransactions })).rejects.toThrow('Extraction incomplete');
    expect(addTransactions).not.toHaveBeenCalled();
    expect(getExtractionFailures(reviewSessionRepository.load())[0].reason).toContain('Row details were not retained');
  });

  it('ordinary warnings are not extraction failures; PDF chunk failures still block', () => {
    const context = { format: 'csv' as const, warnings: ['Review the detected currency.', 'A possible duplicate was found.'] };
    expect(getExtractionFailures(context)).toEqual([]);
    expect(getExtractionFailures({ ...context, format: 'pdf', sourceMetadata: { failedChunks: ['Chunk 2/3'] } }))
      .toEqual([{ location: 'Chunk 2/3', reason: 'Section failed to extract.' }]);
  });

  it('a corrected reimport replaces the failed review instead of inheriting its blocking issues', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Network error')));
    try {
      const input = { defaultCurrency: INR, statementType: 'bank' as const, provider: 'ollama' as const,
        model: 'test-model', baseUrl: 'http://localhost:11434' };
      await runPreReviewPipeline({ ...input, file: makeCsvFile(`${header}\n${good}\ninvalid,Bad,-20`) });
      expect(getExtractionFailures(reviewSessionRepository.load()).length).toBeGreaterThan(0);
      const corrected = await runPreReviewPipeline({ ...input,
        file: makeCsvFile(`${header}\n${good}\n2025-01-02,Corrected,-20`) });
      expect(corrected.transactions).toHaveLength(2);
      expect(getExtractionFailures(corrected)).toEqual([]);
      expect(getExtractionFailures(reviewSessionRepository.load())).toEqual([]);
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('safe ignores versus unresolved nonblank rows', () => {
  it('ignores blank CSV records, repeated headers and explicit zero, but not missing amounts or unproven footers', async () => {
    const csv = `${header}\n${good}\n,,\n   \n${header}\n2025-01-02,Zero,0\n2025-01-03,Missing,\n,Total,-100`;
    const result = await parseCSV(makeCsvFile(csv), { defaultCurrency: INR });
    expect(result.transactions).toHaveLength(1);
    expect(result.parsingErrors).toHaveLength(2);
    expect(result.parsingErrors.map(error => error.rawRow.Description)).toEqual(['Missing', 'Total']);
  });

  it.each(['xls', 'xlsx'] as const)('preserves worksheet row numbers across blanks in %s files', async (extension) => {
    const result = await parseXLS(excelFile([
      ['Date', 'Description', 'Amount'], ['2025-01-01', 'Coffee Shop', -100], [],
      ['Date', 'Description', 'Amount'], ['2025-01-02', 'Zero', 0], ['bad', 'Broken', 20],
    ], extension), { defaultCurrency: INR });
    expect(result.transactions).toHaveLength(1);
    expect(result.parsingErrors).toHaveLength(1);
    expect(result.parsingErrors[0].location).toBe('Worksheet row 6');
  });

  it('retains a missing-column problem as a worksheet-level failure', async () => {
    const result = await parseXLS(excelFile([['Thing', 'Value'], ['Unrecognized', 100]]), { defaultCurrency: INR });
    expect(result.parsingErrors[0]).toMatchObject({ location: 'Worksheet header' });
  });
});
