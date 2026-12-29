import type { RawTextItem } from './extractionTypes';
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from 'pdfjs-dist';
import { debugError } from '@/lib/utils/debug';

export const PASSWORD_REASON = {
  NEED_PASSWORD: 1,
  INCORRECT_PASSWORD: 2,
} as const;

export class PDFPasswordError extends Error {
  public readonly code: number;
  constructor(message: string = 'PDF is password protected', code: number = 1) {
    super(message);
    this.name = 'PDFPasswordError';
    this.code = code;
  }
}

export function isPasswordError(error: unknown): error is PDFPasswordError {
  // Upload catches errors from every stage, including provider authentication.
  // Only the PDF reader can request a document password.
  return error instanceof PDFPasswordError;
}

/**
 * Stage 1: Extract raw text items from a PDF file.
 * Returns flat array of text items with position data and page numbers.
 */
export async function extractTextItems(
  file: File,
  password?: string,
  signal?: AbortSignal,
): Promise<RawTextItem[]> {
  signal?.throwIfAborted();
  const pdfjsLib = await import('pdfjs-dist');
  pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';

  signal?.throwIfAborted();
  const arrayBuffer = await file.arrayBuffer();
  signal?.throwIfAborted();

  const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
  // PDF.js can be waiting for a password or a worker reply. Wake the owner
  // on abort so its finally block can destroy the task even without a reply.
  let onAbort: (() => void) | undefined;
  try {
    const extraction = waitForDocument(loadingTask, password).then(pdf => copyTextItems(pdf, signal));
    if (!signal) return await extraction;
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    return await Promise.race([extraction, cancelled]);
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    // Drop the password-capturing callback and ignore late prompts during teardown.
    loadingTask.onPassword = () => undefined;
    try {
      await loadingTask.destroy();
    } catch {
      // Cleanup must not discard valid text or hide the actual extraction error.
      // Do not log PDF.js error details: they may contain document/password data.
      debugError({ file: 'lib/parsers/extraction/extractTextItems.ts', method: 'extractTextItems' }, 'pdf_extraction', 'PDF resource cleanup failed.');
    }
  }
}

function waitForDocument(task: PDFDocumentLoadingTask, password?: string): Promise<PDFDocumentProxy> {
  return new Promise((resolve, reject) => {
    // Reject our wait before cleanup: PDF.js may otherwise wait indefinitely for
    // a password. Only extractTextItems owns destruction, including this path.
    task.onPassword = (updateCallback: (nextPassword: string) => void, reason: number) => {
      if (reason === PASSWORD_REASON.NEED_PASSWORD && password) {
        try { updateCallback(password); } catch (error) { reject(error); }
      } else {
        const needsPassword = reason === PASSWORD_REASON.NEED_PASSWORD;
        reject(new PDFPasswordError(needsPassword ? 'PDF requires a password' : 'Incorrect password',
          needsPassword ? PASSWORD_REASON.NEED_PASSWORD : PASSWORD_REASON.INCORRECT_PASSWORD));
      }
    };
    // Keep rejection observed even when a password callback settles our wait first.
    task.promise.then(resolve, (error: unknown) => {
      // PDF.js can also reject loading directly instead of invoking onPassword.
      if (error instanceof Error && error.name === 'PasswordException' && 'code' in error &&
          (error.code === PASSWORD_REASON.NEED_PASSWORD || error.code === PASSWORD_REASON.INCORRECT_PASSWORD)) {
        reject(new PDFPasswordError(error.message, error.code));
      } else {
        reject(error);
      }
    });
  });
}

async function copyTextItems(pdf: PDFDocumentProxy, signal?: AbortSignal): Promise<RawTextItem[]> {
  const items: RawTextItem[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    signal?.throwIfAborted();
    const page = await pdf.getPage(i);
    signal?.throwIfAborted();
    const textContent = await page.getTextContent();
    signal?.throwIfAborted();
    for (const item of textContent.items) {
      if (!('str' in item) || !('transform' in item)) continue;
      if (typeof item.str !== 'string' || item.str.trim().length === 0) continue;
      const x = Math.round(item.transform[4]);
      items.push({
        text: item.str.trim(),
        x,
        right: Math.round(x + (item.width ?? 0)),
        y: Math.round(item.transform[5]),
        page: i,
        height: Math.round(Math.abs(item.transform[3] ?? 0) * 10) / 10,
      });
    }
  }
  return items;
}
