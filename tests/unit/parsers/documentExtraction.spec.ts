import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import {
  isPasswordError,
  PASSWORD_REASON,
  PDFPasswordError,
} from '@/lib/parsers/documentExtraction';

// ── pdfjs-dist mock ───────────────────────────────────────────────────────────
// pdfjs-dist requires DOMMatrix (canvas API) which jsdom doesn't provide.
// This is a legitimate external boundary — pdfjs is a binary format parser
// with environment dependencies. We mock it to return realistic positioned
// text items, which exercises the real layout assembly logic:
// y-coordinate grouping, x-sorting, tab insertion, page breaks.

interface MockTextItem {
  str: string;
  transform: number[];
}

interface MockPage {
  getTextContent: () => Promise<{ items: MockTextItem[] }>;
}

const mockGetDocument = vi.fn();
vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: (...args: unknown[]) => mockGetDocument(...args),
}));

function makeTextItem(str: string, x: number, y: number): MockTextItem {
  return { str, transform: [1, 0, 0, 1, x, y] };
}

function setupPdfMock(pages: MockPage[][]) {
  const loadingTask = {
    onPassword: null as ((cb: (pw: string) => void, reason: number) => void) | null,
    promise: Promise.resolve({
      numPages: pages.length,
      getPage: (num: number) => Promise.resolve(pages[num - 1][0]),
    }),
    destroy: vi.fn().mockResolvedValue(undefined),
  };

  mockGetDocument.mockReturnValue(loadingTask);
  return loadingTask;
}

function setupPasswordPdf(reason: number) {
  const loadingTask: {
    onPassword: ((cb: (pw: string) => void, reason: number) => void) | null;
    promise: Promise<unknown>;
    destroy: ReturnType<typeof vi.fn>;
  } = {
    onPassword: null,
    promise: new Promise(() => {}),
    destroy: vi.fn().mockResolvedValue(undefined),
  };

  mockGetDocument.mockReturnValue(loadingTask);

  // The production code sets loadingTask.onPassword inside the Promise constructor,
  // which runs synchronously after the awaits. We need to fire the callback
  // after the production code has assigned onPassword. Using setTimeout ensures
  // it runs after the current microtask queue (which includes the awaits).
  setTimeout(() => {
    if (loadingTask.onPassword) {
      loadingTask.onPassword(() => {}, reason);
    }
  }, 0);

  return loadingTask;
}

function setupPasswordPdfWithCorrectPassword() {
  let resolvePdf: (val: unknown) => void;
  const loadingTask: {
    onPassword: ((cb: (pw: string) => void, reason: number) => void) | null;
    promise: Promise<unknown>;
    destroy: ReturnType<typeof vi.fn>;
  } = {
    onPassword: null,
    promise: new Promise(r => { resolvePdf = r; }),
    destroy: vi.fn().mockResolvedValue(undefined),
  };

  mockGetDocument.mockReturnValue(loadingTask);

  // Fire the password callback after production code assigns onPassword.
  // The production code calls updateCallback(password) when password is provided
  // and reason is NEED_PASSWORD. We treat that as "password accepted" and
  // resolve the PDF promise — so extraction only proceeds if the password path works.
  setTimeout(() => {
    if (loadingTask.onPassword) {
      loadingTask.onPassword(
        (password: string) => {
          // updateCallback was called with the password — resolve the PDF
          void password;
          resolvePdf({
            numPages: 1,
            getPage: () => Promise.resolve({
              getTextContent: () => Promise.resolve({
                items: [makeTextItem('Secret Content', 40, 700)],
              }),
            }),
          });
        },
        PASSWORD_REASON.NEED_PASSWORD,
      );
    }
  }, 0);

  return loadingTask;
}

function makePdfFile(name = 'test.pdf'): File {
  return new File([new ArrayBuffer(8)], name, { type: 'application/pdf' });
}

// ── Noisy bank statement text items ──────────────────────────────────────────
// Simulates realistic positioned text from a multi-page bank statement.
// Each item has (str, x, y) matching what pdfjs would extract.

let noisyPdfPages: MockPage[][];

beforeAll(() => {
  // Page 1: header + summary + transaction table
  const page1Items: MockTextItem[] = [
    // Bank header
    makeTextItem('ACME BANK', 40, 780),
    makeTextItem('Savings Account Statement', 40, 760),
    // Account info
    makeTextItem('Account No: XXXX 1234', 40, 740),
    makeTextItem('IFSC: ACME0001234', 240, 740),
    // Statement details
    makeTextItem('Statement Period: 01/01/2024 to 31/01/2024', 40, 720),
    makeTextItem('Statement Date: 31/01/2024', 40, 705),
    // Summary block — two-column layout (triggers tab separator at x-gap > 50)
    makeTextItem('Opening Balance:', 40, 680),
    makeTextItem('50,000.00', 190, 680),
    makeTextItem('Total Credits:', 40, 665),
    makeTextItem('1,00,000.00', 190, 665),
    makeTextItem('Closing Balance:', 40, 650),
    makeTextItem('1,35,000.00', 190, 650),
    // Transaction table header
    makeTextItem('Date', 40, 620),
    makeTextItem('Description', 120, 620),
    makeTextItem('Debit', 340, 620),
    makeTextItem('Credit', 410, 620),
    makeTextItem('Balance', 480, 620),
    // Transactions — multi-column rows (same y, different x)
    makeTextItem('02/01/2024', 40, 600),
    makeTextItem('SALARY CREDIT - JAN', 120, 600),
    makeTextItem('1,00,000.00', 410, 600),
    makeTextItem('1,50,000.00', 480, 600),
    makeTextItem('03/01/2024', 40, 585),
    makeTextItem('RENT PAYMENT', 120, 585),
    makeTextItem('15,000.00', 340, 585),
    makeTextItem('1,35,000.00', 480, 585),
    makeTextItem('05/01/2024', 40, 570),
    makeTextItem('AMAZON INDIA PVT LTD', 120, 570),
    makeTextItem('2,450.00', 340, 570),
    makeTextItem('1,32,550.00', 480, 570),
    makeTextItem('10/01/2024', 40, 555),
    makeTextItem('NETFLIX SUBSCRIPTION', 120, 555),
    makeTextItem('649.00', 340, 555),
    makeTextItem('1,28,245.00', 480, 555),
    // Footer noise
    makeTextItem('Page 1 of 2', 250, 40),
    makeTextItem('ACME Bank Ltd.', 40, 40),
    // Empty items (should be filtered out)
    makeTextItem('', 40, 500),
    makeTextItem('   ', 40, 500),
  ];

  // Page 2: continued header + more transactions + disclaimer
  const page2Items: MockTextItem[] = [
    makeTextItem('ACME BANK - Continued', 40, 780),
    // Repeated table header (noise)
    makeTextItem('Date', 40, 750),
    makeTextItem('Description', 120, 750),
    makeTextItem('Debit', 340, 750),
    makeTextItem('Credit', 410, 750),
    makeTextItem('Balance', 480, 750),
    // More transactions
    makeTextItem('22/01/2024', 40, 730),
    makeTextItem('ZOMATO - FOOD DELIVERY', 120, 730),
    makeTextItem('355.00', 340, 730),
    makeTextItem('1,54,720.00', 480, 730),
    makeTextItem('26/01/2024', 40, 715),
    makeTextItem('ATM WITHDRAWAL', 120, 715),
    makeTextItem('10,000.00', 340, 715),
    makeTextItem('1,39,720.00', 480, 715),
    makeTextItem('28/01/2024', 40, 700),
    makeTextItem('FLIPKART PURCHASE', 120, 700),
    makeTextItem('4,720.00', 340, 700),
    makeTextItem('1,35,000.00', 480, 700),
    // Closing summary
    makeTextItem('Closing Balance:', 40, 670),
    makeTextItem('1,35,000.00', 190, 670),
    // Disclaimer noise
    makeTextItem('This is a computer-generated statement and does not require a signature.', 40, 640),
    makeTextItem('For queries, contact customer care at 1800-123-4567', 40, 625),
    // Footer
    makeTextItem('Page 2 of 2', 250, 40),
    makeTextItem('ACME Bank Ltd.', 40, 40),
  ];

  noisyPdfPages = [
    [{ getTextContent: () => Promise.resolve({ items: page1Items }) }],
    [{ getTextContent: () => Promise.resolve({ items: page2Items }) }],
  ];
});

beforeEach(() => {
  vi.clearAllMocks();
});

// ── Password helpers ──────────────────────────────────────────────────────────

describe('documentExtraction password helpers', () => {
  it('PDFPasswordError is recognized as a password error', () => {
    const error = new PDFPasswordError('Incorrect password', PASSWORD_REASON.INCORRECT_PASSWORD);

    expect(error.code).toBe(PASSWORD_REASON.INCORRECT_PASSWORD);
    expect(isPasswordError(error)).toBe(true);
  });

  it('recognizes a direct PDF.js password failure only at the loading boundary', async () => {
    const { extractTextFromPDF } = await import('@/lib/parsers/documentExtraction');
    const error = Object.assign(new Error('Password needed'), {
      name: 'PasswordException', code: PASSWORD_REASON.NEED_PASSWORD,
    });
    mockGetDocument.mockReturnValue({ promise: Promise.reject(error), destroy: vi.fn() });
    await expect(extractTextFromPDF(makePdfFile())).rejects.toBeInstanceOf(PDFPasswordError);
    expect(
      isPasswordError({ name: 'PasswordException', code: PASSWORD_REASON.NEED_PASSWORD }),
    ).toBe(false);
    expect(isPasswordError({ message: 'PDF requires a password' })).toBe(false);
    expect(isPasswordError(new PDFPasswordError('test', PASSWORD_REASON.INCORRECT_PASSWORD))).toBe(true);
  });

  it('non-password errors are rejected', () => {
    expect(isPasswordError(new Error('network error'))).toBe(false);
    expect(isPasswordError({ message: 'other failure', code: 99 })).toBe(false);
    expect(isPasswordError(null)).toBe(false);
  });
});

// ── extractTextFromPDF ────────────────────────────────────────────────────────

describe('extractTextFromPDF', () => {
  it('extracts text from a multi-page noisy bank statement', async () => {
    const { extractTextFromPDF } = await import('@/lib/parsers/documentExtraction');
    const task = setupPdfMock(noisyPdfPages);

    const { text } = await extractTextFromPDF(makePdfFile());

    // Header content
    expect(text).toContain('ACME BANK');
    expect(text).toContain('Savings Account Statement');
    // Transactions from page 1
    expect(text).toContain('SALARY CREDIT');
    expect(text).toContain('AMAZON INDIA');
    // Transactions from page 2
    expect(text).toContain('FLIPKART PURCHASE');
    expect(text).toContain('ATM WITHDRAWAL');
    // Summary and noise
    expect(text).toContain('Opening Balance');
    expect(text).toContain('Closing Balance');
    expect(text).toContain('computer-generated statement');
    expect(task.destroy).toHaveBeenCalledOnce();
  });

  it('inserts page break markers between pages', async () => {
    const { extractTextFromPDF } = await import('@/lib/parsers/documentExtraction');
    setupPdfMock(noisyPdfPages);

    const { text } = await extractTextFromPDF(makePdfFile());

    const breaks = text.split('--- PAGE BREAK ---');
    expect(breaks.length).toBeGreaterThanOrEqual(2);
    expect(breaks[0]).toContain('SALARY CREDIT');
    expect(breaks[1]).toContain('FLIPKART PURCHASE');
  });

  it('groups items on same y-coordinate into one line', async () => {
    const { extractTextFromPDF } = await import('@/lib/parsers/documentExtraction');
    setupPdfMock(noisyPdfPages);

    const { text } = await extractTextFromPDF(makePdfFile());

    // "Account No" and "IFSC" share y=740 — should be on the same output line
    const lines = text.split('\n');
    const accountLine = lines.find(l => l.includes('Account No') && l.includes('IFSC'));
    expect(accountLine).toBeDefined();
  });

  it('separates columns with double-pipe when headers are detected', async () => {
    const { extractTextFromPDF } = await import('@/lib/parsers/documentExtraction');
    setupPdfMock(noisyPdfPages);

    const { text } = await extractTextFromPDF(makePdfFile());

    // Header row (Date, Description, Debit, Credit, Balance) triggers column detection
    // All lines use column-based formatting with || separator
    expect(text).toContain('||');
  });

  it('filters out empty and whitespace-only text items', async () => {
    const { extractTextItems } = await import('@/lib/parsers/extraction/extractTextItems');
    setupPdfMock(noisyPdfPages);
    const items = await extractTextItems(makePdfFile());
    expect(items.some(item => item.text === 'ACME BANK')).toBe(true);
    expect(items.filter(item => item.text.trim() === '')).toEqual([]);
    expect(items.filter(item => item.y === 500)).toEqual([]);
  });

  it('sorts lines by y-coordinate descending (top of page first)', async () => {
    const { extractTextFromPDF } = await import('@/lib/parsers/documentExtraction');
    setupPdfMock(noisyPdfPages);

    const { text } = await extractTextFromPDF(makePdfFile());

    // "ACME BANK" (y=780) should appear before "Page 1 of 2" (y=40)
    const bankIdx = text.indexOf('ACME BANK');
    const pageIdx = text.indexOf('Page 1 of 2');
    expect(bankIdx).toBeLessThan(pageIdx);
  });

  it('rejects with PDFPasswordError when password needed and not provided', async () => {
    const { extractTextFromPDF } = await import('@/lib/parsers/documentExtraction');
    const task = setupPasswordPdf(PASSWORD_REASON.NEED_PASSWORD);

    await expect(extractTextFromPDF(makePdfFile())).rejects.toThrow('PDF requires a password');
    expect(task.destroy).toHaveBeenCalledOnce();
  });

  it('provides password when prompted and continues extraction', async () => {
    const { extractTextFromPDF } = await import('@/lib/parsers/documentExtraction');
    const task = setupPasswordPdfWithCorrectPassword();

    const { text } = await extractTextFromPDF(makePdfFile(), 'my-password');

    expect(text).toContain('Secret Content');
    expect(task.destroy).toHaveBeenCalledOnce();
  });

  it('rejects with PDFPasswordError for incorrect password', async () => {
    const { extractTextFromPDF } = await import('@/lib/parsers/documentExtraction');
    const task = setupPasswordPdf(PASSWORD_REASON.INCORRECT_PASSWORD);

    await expect(extractTextFromPDF(makePdfFile(), 'wrong')).rejects.toThrow('Incorrect password');
    expect(task.destroy).toHaveBeenCalledOnce();
  });

  it('propagates errors from PDF parsing', async () => {
    const { extractTextFromPDF } = await import('@/lib/parsers/documentExtraction');

    const loadingTask = {
      onPassword: null as (() => void) | null,
      promise: Promise.reject(new Error('Corrupt PDF data')),
      destroy: vi.fn().mockResolvedValue(undefined),
    };
    mockGetDocument.mockReturnValue(loadingTask);

    await expect(extractTextFromPDF(makePdfFile())).rejects.toThrow('Corrupt PDF data');
    expect(loadingTask.destroy).toHaveBeenCalledOnce();
  });

  it('extracts from a single-page PDF', async () => {
    const { extractTextFromPDF } = await import('@/lib/parsers/documentExtraction');
    setupPdfMock([
      [{ getTextContent: () => Promise.resolve({ items: [
        makeTextItem('Single Page Content', 40, 700),
        makeTextItem('More Text', 40, 680),
      ] }) }],
    ]);

    const { text } = await extractTextFromPDF(makePdfFile());

    expect(text).toContain('Single Page Content');
    expect(text).toContain('More Text');
    // Single-page PDFs have no page break markers
    expect(text).not.toContain('--- PAGE BREAK ---');
  });

  it('handles PDF with no text items on a page', async () => {
    const { extractTextFromPDF } = await import('@/lib/parsers/documentExtraction');
    setupPdfMock([
      [{ getTextContent: () => Promise.resolve({ items: [] }) }],
    ]);

    const { text } = await extractTextFromPDF(makePdfFile());

    // No text items → empty output (page breaks are only between content pages)
    expect(text).toBe('');
  });
});

// ── Measurement summary (row-content-hygiene spec Part E) ────────────────────
// The content-free numbers log: per-region column extents, inter-column gaps,
// dateless-line heights, row-gap rhythm. Numbers only — never item text.

describe('measurement summary log', () => {
  it('emits a STACKS entry per detected region, containing no statement text', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { extractTextFromPDF } = await import('@/lib/parsers/documentExtraction');
      setupPdfMock(noisyPdfPages);

      vi.stubEnv('DEBUG_LOGGING', 'false');
      vi.stubEnv('SENSITIVE_DEBUG_LOGGING', 'false');
      await extractTextFromPDF(makePdfFile());
      expect(JSON.stringify(consoleSpy.mock.calls)).not.toContain('STACKS region=');
      consoleSpy.mockClear();

      vi.stubEnv('SENSITIVE_DEBUG_LOGGING', 'true');
      await extractTextFromPDF(makePdfFile());

      const measureEntries = consoleSpy.mock.calls
        .map((call) => JSON.stringify(call))
        .filter((s) => s.includes('STACKS region='));

      // The noisy fixture's transaction table is detected, so at least one
      // measurement entry exists.
      expect(measureEntries.length).toBeGreaterThanOrEqual(1);

      // Format sanity: stack groups, gap scales, and row rhythm are present.
      expect(measureEntries[0]).toContain('groups=');
      expect(measureEntries[0]).toContain('sameRowGaps=');
      expect(measureEntries[0]).toContain('rowGaps=');
      // The old header-bounds log is gone.
      expect(measureEntries.join(' ')).not.toContain('cols=[L');

      // Privacy invariant: no item text leaks into the measurement entry.
      // The fixture's distinctive strings must not appear.
      expect(measureEntries.join(' ')).not.toContain('SALARY CREDIT');
      expect(measureEntries.join(' ')).not.toContain('FLIPKART');
      expect(measureEntries.join(' ')).not.toContain('ZOMATO');
    } finally {
      consoleSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});
