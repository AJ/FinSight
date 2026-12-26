/** Returning from an async iterator does not close its HTTP response body. */
async function closeStreamReader(reader: ReadableStreamDefaultReader<Uint8Array>, reachedEof: boolean): Promise<void> {
  try {
    if (!reachedEof) {
      // Cleanup must not replace the original stream error or an already emitted result.
      try { await reader.cancel(); } catch { /* The body may already have been aborted. */ }
    }
  } finally {
    reader.releaseLock();
  }
}

// Network reads can split a line or even a single UTF-8 character. Returning
// early from either protocol parser also closes the underlying HTTP body.
export async function* readStreamLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let reachedEof = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      reachedEof = done;
      pending += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const lines = pending.split('\n');
      pending = done ? '' : lines.pop() ?? '';
      for (const line of lines) if (line.trim()) yield line.trim();
      if (done) return;
    }
  } finally {
    await closeStreamReader(reader, reachedEof);
  }
}
