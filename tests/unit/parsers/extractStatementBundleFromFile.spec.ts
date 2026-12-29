import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractStatementBundleFromFile, extractStatementBundleFromRawText } from '@/lib/parsers/extractStatementBundle';
import { pdfjsFixture } from '../helpers/pdfjsFixture';
import { workbookFile } from '../helpers/workbookFixture';
import { extractionTransport } from '../helpers/extractionTransport';
import { setTestContext } from '../helpers/modelTransport';
vi.mock('pdfjs-dist', async () => {
  const { pdfjsFixture } = await import('../helpers/pdfjsFixture');
  return { GlobalWorkerOptions: {}, getDocument: () => pdfjsFixture.open() };
});
const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const llmConfig = { provider: 'ollama' as const, baseUrl: 'http://localhost:11434', model: 'synthetic' };
const row = { date: '2025-11-02', description: 'First merchant', amount: 100, type: 'debit', sourceLine: 1 };
const stages: string[] = [];
beforeEach(() => {
  stages.length = 0; setTestContext({}); pdfjsFixture.text = '2025-11-02 First merchant 100.00';
  pdfjsFixture.waitForText = undefined;
  vi.stubGlobal('fetch', extractionTransport([row], false, stages));
});
afterEach(() => vi.unstubAllGlobals());
const pdf = () => new File(['PDF bytes supplied through the PDF.js boundary'], 'statement.pdf');
const extract = () => extractStatementBundleFromFile({ file: pdf(), defaultCurrency: INR, statementType: 'bank', llmConfig });
describe('real file extraction contracts', () => {
  it('requires model configuration for PDF before decoding', async () => {
    await expect(extractStatementBundleFromFile({ file: pdf(), defaultCurrency: INR })).rejects.toThrow('LLM runtime configuration is required');
  });
  it('rejects a PDF with no extractable text', async () => {
    pdfjsFixture.text = '   ';
    await expect(extract()).rejects.toThrow('No text found in file');
  });
  it('runs PDF layout, extraction and validation without a calibration generation', async () => {
    const result = await extract();
    expect(result.transactions.map(t => [t.description, t.amount, t.type])).toEqual([['First merchant', 100, 'debit']]);
    expect(result.format).toBe('pdf'); expect(stages).not.toContain('calibration');
    expect(stages).toContain('summary'); expect(stages).toContain('transactions');
  });
  it.each(['statement.csv', 'statement.xls', 'statement.xlsx'])('decodes genuine %s contents without model extraction', async name => {
    const file = name.endsWith('.csv')
      ? new File(['Date,Description,Debit,Credit\r\n2025-11-02,"Grocery, Central",100.25,\r\n2025-11-03,Refund,,20.50'], name)
      : workbookFile([
          { Date: '2025-11-02', Description: 'Grocery, Central', Debit: 100.25, Credit: '' },
          { Date: '2025-11-03', Description: 'Refund', Debit: '', Credit: 20.50 },
        ], name);
    const progress: string[] = [];
    const result = await extractStatementBundleFromFile({ file, defaultCurrency: INR, statementType: 'bank', onProgress: message => progress.push(message) });
    expect(result.parsingErrors).toEqual([]);
    expect(result.transactions.map(t => [t.description, t.amount, t.type, t.localCurrency?.code])).toEqual([
      ['Grocery, Central', 100.25, 'debit', 'INR'],
      ['Refund', 20.50, 'credit', 'INR'],
    ]);
    expect(stages).toEqual([]); expect(progress).toEqual([name.endsWith('.csv') ? 'Parsing CSV...' : 'Parsing Excel file...']);
  });
  it.each(['statement.xls', 'statement.xlsx'])('rejects %s before duplicate worksheets can double the postings', async name => {
    const file = workbookFile([{ Date: '2025-11-02', Description: 'Grocery', Debit: 100, Credit: '' }], name, 2);
    await expect(extractStatementBundleFromFile({ file, defaultCurrency: INR, statementType: 'bank' }))
      .rejects.toThrow('multiple worksheets');
    expect(stages).toEqual([]);
  });
  it('reports real PDF progress in order', async () => {
    const progress: string[] = [];
    await extractStatementBundleFromFile({ file: pdf(), defaultCurrency: INR, statementType: 'bank', llmConfig, onProgress: message => progress.push(message) });
    expect(progress).toEqual(['Extracting text from document...', 'Parsing statement...']);
  });
  it('rejects unsupported file types', async () => {
    await expect(extractStatementBundleFromFile({ file: new File(['content'], 'statement.txt'), defaultCurrency: INR })).rejects.toThrow('Unsupported file format');
  });
  it('propagates a genuine provider failure through the real raw-text pipeline', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ error: 'unavailable' }, { status: 400 }));
    await expect(extractStatementBundleFromRawText({ rawText: pdfjsFixture.text, defaultCurrency: INR, fileName: 'statement.pdf', format: 'pdf', statementType: 'bank', llmConfig })).rejects.toThrow('Pipeline failed:');
  });
});
