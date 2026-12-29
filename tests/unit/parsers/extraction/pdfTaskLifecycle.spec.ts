import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractTextItems, PASSWORD_REASON, PDFPasswordError } from '@/lib/parsers/extraction/extractTextItems';

const { getDocument } = vi.hoisted(() => ({ getDocument: vi.fn() }));
vi.mock('pdfjs-dist', () => ({ GlobalWorkerOptions: {}, getDocument }));

type PasswordCallback = (update: (password: string) => void, reason: number) => void;
function deferred<T>() {
  let resolve: (value: T) => void = () => { throw new Error('Promise not initialized'); };
  let reject: (error: unknown) => void = () => { throw new Error('Promise not initialized'); };
  const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
  return { promise, resolve, reject };
}

function documentWithText(numPages = 1) {
  return {
    numPages,
    getPage: vi.fn(async () => ({
      getTextContent: vi.fn(async () => ({ items: [
        { str: '  Purchase  ', transform: [1, 0, 0, 8, 20.2, 50.4], width: 31 },
        { str: ' ', transform: [1, 0, 0, 8, 0, 0] },
        { type: 'beginMarkedContent' },
      ] })),
    })),
  };
}

function setupTask() {
  const loading = deferred<ReturnType<typeof documentWithText>>();
  const assigned = deferred<void>();
  let passwordCallback: PasswordCallback | null = null;
  const task = {
    promise: loading.promise,
    destroy: vi.fn(async () => {}),
    get onPassword() { return passwordCallback; },
    set onPassword(callback: PasswordCallback | null) { passwordCallback = callback; assigned.resolve(); },
  };
  getDocument.mockReturnValue(task);
  const requestPassword = (reason: number, update = vi.fn()) => {
    if (!passwordCallback) throw new Error('Password callback was not installed');
    passwordCallback(update, reason);
    return update;
  };
  return { task, loading, assigned: assigned.promise, requestPassword };
}

const file = () => new File(['fake PDF bytes'], 'test.pdf', { type: 'application/pdf' });
const item = { text: 'Purchase', x: 20, right: 51, y: 50, page: 1, height: 8 };

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

describe('PDF task lifetime', () => {
  it('copies every page before destroying once and waits for teardown', async () => {
    const { task, loading, assigned } = setupTask();
    const cleanup = deferred<void>();
    task.destroy.mockImplementation(() => cleanup.promise);
    const pdf = documentWithText(2);
    const extraction = extractTextItems(file());
    let finished = false;
    void extraction.then(() => { finished = true; });
    await assigned;
    loading.resolve(pdf);
    await vi.waitFor(() => expect(task.destroy).toHaveBeenCalledOnce());
    expect(pdf.getPage.mock.calls).toEqual([[1], [2]]);
    expect(finished).toBe(false);
    cleanup.resolve();
    expect(await extraction).toEqual([item, { ...item, page: 2 }]);
    expect(task.destroy).toHaveBeenCalledOnce();
    expect(console.error).not.toHaveBeenCalled();
  });

  it.each(['load', 'page', 'text'] as const)('preserves the original %s error and destroys once', async stage => {
    const { task, loading, assigned } = setupTask();
    const failure = new Error(`${stage} failed`);
    const pdf = documentWithText();
    if (stage === 'page') pdf.getPage.mockRejectedValue(failure);
    if (stage === 'text') pdf.getPage.mockResolvedValue({ getTextContent: vi.fn().mockRejectedValue(failure) });
    const extraction = extractTextItems(file());
    const rejected = expect(extraction).rejects.toBe(failure);
    await assigned;
    if (stage === 'load') loading.reject(failure); else loading.resolve(pdf);
    await rejected;
    expect(task.destroy).toHaveBeenCalledOnce();
  });

  it.each([PASSWORD_REASON.NEED_PASSWORD, PASSWORD_REASON.INCORRECT_PASSWORD])(
    'rejects password reason %s without waiting forever for the loading promise', async reason => {
      const { task, assigned, requestPassword } = setupTask();
      const extraction = extractTextItems(file());
      const rejected = expect(extraction).rejects.toMatchObject({ name: 'PDFPasswordError', code: reason });
      await assigned;
      requestPassword(reason);
      await rejected;
      expect(task.destroy).toHaveBeenCalledOnce();
    });

  it('continues with a correct supplied password and cleans up only after reading', async () => {
    const { task, loading, assigned, requestPassword } = setupTask();
    const extraction = extractTextItems(file(), 'secret');
    await assigned;
    const update = requestPassword(PASSWORD_REASON.NEED_PASSWORD);
    expect(update).toHaveBeenCalledWith('secret');
    expect(task.destroy).not.toHaveBeenCalled();
    loading.resolve(documentWithText());
    expect(await extraction).toEqual([item]);
    expect(task.destroy).toHaveBeenCalledOnce();
  });

  it('rejects a wrong supplied password after the initial password request', async () => {
    const { task, assigned, requestPassword } = setupTask();
    const extraction = extractTextItems(file(), 'wrong');
    const rejected = expect(extraction).rejects.toMatchObject({ name: 'PDFPasswordError', code: 2 });
    await assigned;
    requestPassword(PASSWORD_REASON.NEED_PASSWORD);
    requestPassword(PASSWORD_REASON.INCORRECT_PASSWORD);
    await rejected;
    expect(task.destroy).toHaveBeenCalledOnce();
  });

  it('preserves an exception from the password update callback and cleans up', async () => {
    const { task, assigned, requestPassword } = setupTask();
    const failure = new Error('password update failed');
    const extraction = extractTextItems(file(), 'secret');
    const rejected = expect(extraction).rejects.toBe(failure);
    await assigned;
    requestPassword(PASSWORD_REASON.NEED_PASSWORD, vi.fn(() => { throw failure; }));
    await rejected;
    expect(task.destroy).toHaveBeenCalledOnce();
  });

  it.each(['success', 'load', 'page', 'password'] as const)(
    'handles asynchronous cleanup rejection without replacing %s', async outcome => {
      const { task, loading, assigned, requestPassword } = setupTask();
      task.destroy.mockRejectedValue(new Error('private cleanup details must not be logged'));
      const failure = new Error('original failure');
      const pdf = documentWithText();
      if (outcome === 'page') pdf.getPage.mockRejectedValue(failure);
      const extraction = extractTextItems(file());
      const result = outcome === 'success' ? expect(extraction).resolves.toEqual([item])
        : outcome === 'password' ? expect(extraction).rejects.toBeInstanceOf(PDFPasswordError)
          : expect(extraction).rejects.toBe(failure);
      await assigned;
      if (outcome === 'password') requestPassword(PASSWORD_REASON.NEED_PASSWORD);
      else if (outcome === 'load') loading.reject(failure);
      else loading.resolve(pdf);
      await result;
      expect(task.destroy).toHaveBeenCalledOnce();
      expect(console.error).toHaveBeenCalledExactlyOnceWith(
        '[lib/parsers/extraction/extractTextItems.ts:extractTextItems]',
        'pdf_extraction', 'PDF resource cleanup failed.',
      );
    });

  it('handles a synchronous destroy exception without discarding valid text', async () => {
    const { task, loading, assigned } = setupTask();
    task.destroy.mockImplementation(() => { throw new Error('cleanup failed'); });
    const extraction = extractTextItems(file());
    await assigned;
    loading.resolve(documentWithText());
    expect(await extraction).toEqual([item]);
    expect(task.destroy).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      '[lib/parsers/extraction/extractTextItems.ts:extractTextItems]',
      'pdf_extraction', 'PDF resource cleanup failed.',
    );
  });

  it('preserves the password error when destruction rejects the loading promise', async () => {
    const { task, loading, assigned, requestPassword } = setupTask();
    task.destroy.mockImplementation(async () => { loading.reject(new Error('worker destroyed')); });
    const extraction = extractTextItems(file());
    const rejected = expect(extraction).rejects.toMatchObject({ name: 'PDFPasswordError', code: 1 });
    await assigned;
    requestPassword(PASSWORD_REASON.NEED_PASSWORD);
    requestPassword(PASSWORD_REASON.INCORRECT_PASSWORD);
    await rejected;
    expect(task.destroy).toHaveBeenCalledOnce();
  });

  it('cleans up independent concurrent calls without cross-destroying their tasks', async () => {
    const first = setupTask();
    const firstResult = extractTextItems(file());
    await first.assigned;
    const second = setupTask();
    const secondResult = extractTextItems(file());
    await second.assigned;
    second.loading.resolve(documentWithText());
    expect(await secondResult).toEqual([item]);
    expect(first.task.destroy).not.toHaveBeenCalled();
    first.loading.resolve(documentWithText());
    expect(await firstResult).toEqual([item]);
    expect(first.task.destroy).toHaveBeenCalledOnce();
    expect(second.task.destroy).toHaveBeenCalledOnce();
  });

  it('releases each task across repeated extractions', async () => {
    for (let index = 0; index < 5; index++) {
      const { task, loading, assigned } = setupTask();
      const extraction = extractTextItems(file());
      await assigned;
      loading.resolve(documentWithText());
      expect(await extraction).toEqual([item]);
      expect(task.destroy).toHaveBeenCalledOnce();
    }
    expect(getDocument).toHaveBeenCalledTimes(5);
  });

  it('rejects the whole extraction if page two fails after a valid first page', async () => {
    const { task, assigned, loading } = setupTask();
    const pdf = documentWithText(2);
    const original = pdf.getPage.getMockImplementation()!;
    const failure = new Error('page two failed');
    pdf.getPage.mockImplementationOnce(original).mockRejectedValueOnce(failure);
    const result = extractTextItems(file());
    await assigned;
    loading.resolve(pdf);
    await expect(result).rejects.toBe(failure);
    expect(pdf.getPage.mock.calls).toEqual([[1], [2]]);
    expect(task.destroy).toHaveBeenCalledOnce();
  });

  it('does not create a task for a cancelled request', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(extractTextItems(file(), undefined, controller.signal)).rejects.toBe(controller.signal.reason);
    expect(getDocument).not.toHaveBeenCalled();
  });

  it.each(['loading', 'password', 'page', 'text'] as const)(
    'cancels during %s without waiting for a worker reply or starting page two', async stage => {
      const { task, assigned, loading, requestPassword } = setupTask();
      const controller = new AbortController();
      const pdf = documentWithText(2);
      const page = await pdf.getPage();
      pdf.getPage.mockClear();
      const pendingPage = deferred<typeof page>();
      const pendingText = deferred<Awaited<ReturnType<typeof page.getTextContent>>>();
      pdf.getPage.mockReturnValue(pendingPage.promise);
      page.getTextContent.mockReturnValue(pendingText.promise);
      const result = extractTextItems(file(), 'secret', controller.signal);
      await assigned;
      if (stage === 'password') expect(requestPassword(1)).toHaveBeenCalledWith('secret');
      if (stage === 'page' || stage === 'text') {
        loading.resolve(pdf);
        await vi.waitFor(() => expect(pdf.getPage).toHaveBeenCalledOnce());
        if (stage === 'text') {
          pendingPage.resolve(page);
          await vi.waitFor(() => expect(page.getTextContent).toHaveBeenCalledOnce());
        }
      }
      controller.abort();
      await expect(result).rejects.toBe(controller.signal.reason);
      expect(task.destroy).toHaveBeenCalledOnce();
      expect(requestPassword(1)).not.toHaveBeenCalled();
      loading.resolve(pdf);
      pendingPage.resolve(page);
      pendingText.resolve({ items: [] });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(pdf.getPage).toHaveBeenCalledTimes(stage === 'page' || stage === 'text' ? 1 : 0);
      expect(page.getTextContent).toHaveBeenCalledTimes(stage === 'text' ? 1 : 0);
      expect(task.destroy).toHaveBeenCalledOnce();
    });
});
