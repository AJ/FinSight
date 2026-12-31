import { describe, it, expect } from 'vitest';
import { geometryHeaderForChunk, verifiedEchoHeader } from '@/lib/parsers/chunkHeaderInjection';

describe('geometryHeaderForChunk', () => {
  const numberedLines = [
    '1||Statement',
    '2||Date||Description||Amount',   // header, index 1
    '3||02/04/2025||AMAZON||5000',    // row, index 2
    '4||05/04/2025||FLIPKART||8000',  // row, index 3
  ];
  const tables = [{ headerLineIndex: 1, dataRowLineIndexes: [2, 3] }];

  it('returns the numbered header line for a chunk covering rows but not the header', () => {
    expect(geometryHeaderForChunk({ startLine: 2, endLine: 3 }, tables, numberedLines))
      .toBe('2||Date||Description||Amount');
  });

  it('returns null when the chunk already contains the header', () => {
    expect(geometryHeaderForChunk({ startLine: 0, endLine: 3 }, tables, numberedLines)).toBeNull();
  });

  it('returns null when the chunk covers no table rows (e.g. trailing summary text)', () => {
    expect(geometryHeaderForChunk({ startLine: 10, endLine: 20 }, tables, numberedLines)).toBeNull();
  });

  it('prefers the current heading over an earlier echo and never repeats an echo in the body', () => {
    const range = { startLine: 1, endLine: 3 };
    expect(geometryHeaderForChunk(range, tables, numberedLines, '1||Earlier')).toBeNull();
    expect(geometryHeaderForChunk(range, [], numberedLines, numberedLines[1])).toBeNull();
    expect(geometryHeaderForChunk(range, [], numberedLines, '1||Earlier')).toBe('1||Earlier');
  });

  it('returns null when there are no tables (fallback path)', () => {
    expect(geometryHeaderForChunk({ startLine: 2, endLine: 3 }, [], numberedLines)).toBeNull();
  });

  it('skips a table whose header index is out of range', () => {
    const broken = [{ headerLineIndex: 99, dataRowLineIndexes: [2] }];
    expect(geometryHeaderForChunk({ startLine: 2, endLine: 3 }, broken, numberedLines)).toBeNull();
  });
});

describe('verifiedEchoHeader', () => {
  const chunkText = '1||Statement\n2||Date||Description||Amount\n3||02/04/2025||AMAZON||5000';

  it('accepts an echo that is a whole line of the chunk', () => {
    expect(verifiedEchoHeader('2||Date||Description||Amount', chunkText))
      .toBe('2||Date||Description||Amount');
  });

  it('rejects a garbled/invented header (not present in the chunk)', () => {
    expect(verifiedEchoHeader('99||Not A Real Line', chunkText)).toBeNull();
  });

  it('rejects a partial substring that is not a whole line', () => {
    // "Date||Description||Amount" occurs INSIDE a line but is not itself a line;
    // injecting it would break the every-line-starts-with-a-number shape.
    expect(verifiedEchoHeader('Date||Description||Amount', chunkText)).toBeNull();
  });

  it('rejects null, undefined, and whitespace echoes', () => {
    expect(verifiedEchoHeader(null, chunkText)).toBeNull();
    expect(verifiedEchoHeader(undefined, chunkText)).toBeNull();
    expect(verifiedEchoHeader('   ', chunkText)).toBeNull();
  });

  it('trims trailing whitespace from a matching echo', () => {
    expect(verifiedEchoHeader('2||Date||Description||Amount  ', chunkText))
      .toBe('2||Date||Description||Amount');
  });
});
