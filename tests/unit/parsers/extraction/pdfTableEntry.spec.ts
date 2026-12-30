import { afterEach, expect, it, vi } from 'vitest';
import { extractTextFromPDF } from '@/lib/parsers/extraction/pdfExtractionPipeline';
import { normalizeStatementWithLineMap } from '@/lib/parsers/normalization';
import { formatCreditCardTransactionInput } from '@/lib/parsers/lineNumbering';

const { getDocument } = vi.hoisted(() => ({ getDocument: vi.fn() }));
vi.mock('pdfjs-dist', () => ({ GlobalWorkerOptions: {}, getDocument }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  getDocument.mockReset();
});

function cell(str: string, x: number, y: number) {
  return { str, width: str.length * 5, transform: [1, 0, 0, 10, x, y] };
}

function readPages(pages: ReturnType<typeof cell>[][], signal?: AbortSignal) {
  getDocument.mockReturnValue({
    destroy: async () => {},
    promise: Promise.resolve({
      numPages: pages.length,
      getPage: async (n: number) => ({ getTextContent: async () => ({ items: pages[n - 1] }) }),
    }),
  });
  return extractTextFromPDF(new File(['synthetic'], 'example.pdf'), undefined, signal);
}

const heading = [cell('Date', 20, 150), cell('Description', 130, 150), cell('Amount', 330, 150)];

it('retains page order and absolute source positions through the actual PDF pipeline', async () => {
  const pages = [
    [cell('First', 10, 90)],
    [cell('Second', 10, 200), ...heading, cell('15/01', 20, 130), cell('Cafe', 130, 130),
      cell('1,234.', 330, 130), cell('50', 361, 130)],
    [cell('Third', 10, 300)],
  ];
  const result = await readPages(pages);
  const { text, lineMap } = normalizeStatementWithLineMap(result.text);
  expect(text.split('\n')).toEqual([
    'First', '', '--- PAGE BREAK ---', '', 'Second', 'Date||Description||Amount',
    '15/01||Cafe||1,234.50', '', '--- PAGE BREAK ---', '', 'Third',
  ]);
  expect(result.tables).toMatchObject([{ headerLineIndex: 5, dataRowLineIndexes: [6] }]);
  expect(lineMap[6]).toBe(6);
  expect(formatCreditCardTransactionInput(text, result.tables)).toContain('7||[1] "15/01"||[2] "Cafe"||[3] "1,234.50"');
});

it('keeps detailed diagnostics out of routine output without changing extraction', async () => {
  vi.stubEnv('DEBUG_LOGGING', 'false');
  vi.stubEnv('SENSITIVE_DEBUG_LOGGING', 'false');
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const pages = [[...heading, cell('15/01/2025', 20, 130), cell('SensitiveMerchant', 130, 130), cell('250', 330, 130)]];
  const routine = await readPages(pages);
  expect(routine.tables).toHaveLength(1);
  expect(JSON.stringify(log.mock.calls)).not.toContain('SensitiveMerchant');
  vi.stubEnv('SENSITIVE_DEBUG_LOGGING', 'true');
  expect(await readPages(pages)).toEqual(routine);
  const detailed = JSON.stringify(log.mock.calls);
  expect(detailed).toContain('SensitiveMerchant');
  expect(detailed).toContain('Pipeline summary');
});

it('stops PDF reading when cancellation occurs during a page read', async () => {
  const controller = new AbortController();
  const destroy = vi.fn(async () => {});
  const getPage = vi.fn(async () => ({ getTextContent: async () => {
    controller.abort();
    return { items: heading };
  } }));
  getDocument.mockReturnValue({ promise: Promise.resolve({ numPages: 2, getPage }), destroy });
  await expect(extractTextFromPDF(new File(['bytes'], 'sample.pdf'), undefined, controller.signal))
    .rejects.toMatchObject({ name: 'AbortError' });
  expect(getPage).toHaveBeenCalledTimes(1);
  expect(destroy).toHaveBeenCalledTimes(1);
});
