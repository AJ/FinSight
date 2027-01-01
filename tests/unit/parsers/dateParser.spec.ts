import { describe, it, expect } from 'vitest';
import { parseDate, extractDateFromText, extractAllDatesFromText, identifyStatementDateOrder, isDateInterpretationUncertain, readSourceDateText, excelSerialToDate, DATE_MONTH_SEP } from '@/lib/parsers/dateParser';

describe('per-row date interpretation uncertainty', () => {
  const unknown = identifyStatementDateOrder('04/07/2025');
  it.each(['04/07/2025', '04-07-2025', '04.07.2025', '2025-07-04', '20250704'])(
    'keeps ambiguous source %s advisory when no order is established', text => {
      expect(isDateInterpretationUncertain(text, unknown)).toBe(true);
    });
  it.each(['15/07/2025', '07/15/2025', '05/05/2025', '4 July 2025', '2025-07-15', '04/07/2025 15:31:58'])(
    'recognizes an independently clear or source-supported date %s', text => {
      expect(isDateInterpretationUncertain(text, identifyStatementDateOrder('15/07/2025'))).toBe(false);
    });
  it.each([undefined, null, 42, {}, '', 'not a supported date', '31/02/2025', 'x'.repeat(161)])(
    'does not invent source evidence for %j', value => {
      expect(isDateInterpretationUncertain(value, unknown)).toBe(true);
    });
  it('preserves an unavailable or copied date without replacing it with an interpretation', () => {
    expect(readSourceDateText(null)).toBeUndefined();
    expect(readSourceDateText(' 04/07/2025 15:31:58 ')).toBe('04/07/2025 15:31:58');
    expect(isDateInterpretationUncertain('04/07/2025', identifyStatementDateOrder('15/07/2025\n07/16/2025'))).toBe(true);
  });
  it('reads a clear date without removing the surrounding text from the source record', () => {
    const text = 'null 27/07/2025 14:11:40';
    expect(isDateInterpretationUncertain(text, unknown)).toBe(false);
    expect(readSourceDateText(text)).toBe(text);
  });
  it.each(['null 04/07/2025 14:11:40', 'null 31/02/2025', 'Posted 27/07/2025 Value 28/07/2025'])(
    'keeps ambiguous, invalid or competing dates uncertain in %s', text => {
      expect(isDateInterpretationUncertain(text, unknown)).toBe(true);
    });
});

describe('dotted calendar dates', () => {
  it.each(['07.15.2025', '07.15.25', '07.15.2025 11:25'])('uses %s to support earlier dotted dates only', anchor => {
    const evidence = identifyStatementDateOrder('04.07.2025\n' + anchor);
    expect(parseDate(anchor)).toEqual(new Date(2025, 6, 15));
    expect(extractAllDatesFromText('04.07.2025 04/07/2025', evidence)).toEqual([new Date(2025, 3, 7)]);
    expect(isDateInterpretationUncertain('04.07.2025', evidence)).toBe(false);
    expect(isDateInterpretationUncertain('04/07/2025', evidence)).toBe(true);
  });
  it('checks leap days before accepting an example', () => {
    expect(parseDate('02.29.2024')).toEqual(new Date(2024, 1, 29));
    expect(parseDate('02.29.2025')).toBeNull();
    expect(extractAllDatesFromText('04.07.2025', identifyStatementDateOrder('02.29.2025'))).toEqual([]);
  });
  it('uses independent evidence in the same document', () => {
    const order = identifyStatementDateOrder('07/15/2025 15.07.2025');
    expect(extractAllDatesFromText('04.07.2025 and 04/07/2025', order))
      .toEqual([new Date(2025, 6, 4), new Date(2025, 3, 7)]);
  });
});

describe('statement-wide numeric date-order evidence', () => {
  it.each(['15/07/2025', '15-07-2025', '15 07 2025', '15/07/25'])(
    'uses valid source date %s to establish DMY', source => {
      expect(identifyStatementDateOrder(`04/07/2025 ร้านค้า\n${source} 14:30:00 दुकान`)).toEqual({
        kind: 'determined', order: 'DMY', example: { source, normalized: '2025-07-15' },
      });
    },
  );
  it.each(['07/15/2025', '07-15-2025', '07 15 2025', '07/15/25'])(
    'uses valid source date %s to establish MDY', source => {
      expect(identifyStatementDateOrder(`04/07/2025 Example\n${source} Example`)).toEqual({
        kind: 'determined', order: 'MDY', example: { source, normalized: '2025-07-15' },
      });
    },
  );
  it.each(['', 'No dates', '2025-07-15', '15 July 2025', '20250715',
    '31/02/2025', '02/29/2025', '15/99/2025', '2025-15-07',
    'REF15/07/2025ABC 12320250715999', 'REF15/07/2025-16/07/2025XYZ'])(
    'does not manufacture evidence from %s', text => {
      expect(identifyStatementDateOrder(text)).toEqual({ kind: 'unknown', reason: 'no_usable_numeric_dates' });
    },
  );
  it('keeps all-ambiguous dates unknown regardless of repetition or issuer', () => {
    expect(identifyStatementDateOrder('US BANK USD\n' + '04/07/2025\n'.repeat(100))).toEqual({
      kind: 'unknown', reason: 'ambiguous_numeric_dates',
    });
    expect(identifyStatementDateOrder('05/05/2025')).toEqual({ kind: 'unknown', reason: 'ambiguous_numeric_dates' });
  });
  it('reports conflict despite a majority and preserves each source example', () => {
    expect(identifyStatementDateOrder('15/07/2025\n'.repeat(100) + '07/16/2025')).toEqual({
      kind: 'conflicting', dmyExample: { source: '15/07/2025', normalized: '2025-07-15' },
      mdyExample: { source: '07/16/2025', normalized: '2025-07-16' },
    });
  });
  it('validates leap days before using them as evidence', () => {
    expect(identifyStatementDateOrder('29/02/2025\n02/29/2024')).toEqual({
      kind: 'determined', order: 'MDY', example: { source: '02/29/2024', normalized: '2024-02-29' },
    });
  });
  it('retains independent range endpoints and ignores invalid date fragments', () => {
    expect(identifyStatementDateOrder('period 15/07/2025-16/07/2025')).toMatchObject({ kind: 'determined', order: 'DMY' });
    expect(identifyStatementDateOrder('2025-15-07\n07/16/2025')).toMatchObject({ kind: 'determined', order: 'MDY' });
  });
  it('does not leak evidence across statements or change existing scanner results', () => {
    const source = 'value 04/07/2025; posted 07/15/2025';
    const before = extractAllDatesFromText(source);
    expect(identifyStatementDateOrder(source)).toMatchObject({ kind: 'determined', order: 'MDY' });
    expect(identifyStatementDateOrder('04/07/2025')).toMatchObject({ kind: 'unknown' });
    expect(extractAllDatesFromText(source)).toEqual(before);
  });
  it('bounds the supporting example even when date components have excessive spacing', () => {
    expect(identifyStatementDateOrder(`15${' '.repeat(1000)}07${'\t'.repeat(1000)}2025`)).toEqual({
      kind: 'determined', order: 'DMY', example: { source: '15 07 2025', normalized: '2025-07-15' },
    });
  });
});

it('keeps the full year after a row number and scans each range endpoint once', () => {
  expect(extractAllDatesFromText('1 15 07 2025 Payment')).toEqual([new Date(2025, 6, 15)]);
  const dates = extractAllDatesFromText('01/03/2025-31/03/2025\n'.repeat(1000));
  expect(dates).toHaveLength(2000);
  expect(dates.slice(-2)).toEqual([new Date(2025, 2, 1), new Date(2025, 2, 31)]);
  expect(extractDateFromText('ref-01/03/2025-31/03/2025XYZ')).toBeNull();
});

describe('date field and source scanner agreement', () => {
  it.each(['15 Jan2024', '15-Jan24', '15/01/2024 15:00 IST', '15/01/2024 15:00 +0530',
    '15/01/2024 15:00 GMT+05:30', '2024-01-15 14:30:15.000', '2024-01-15 14:30:15.123 UTC'])(
    'retains the printed day for %s', value => {
      expect(parseDate(value)).toEqual(new Date(2024, 0, 15));
      expect(extractAllDatesFromText('Posted ' + value)).toEqual([new Date(2024, 0, 15)]);
    });
  it.each(['15/01/0024', '15.01.0024', '15 Jan 0024', 'Jan 15, 0024', 'Money 15/01/2024',
    '15/01/2024 15:00 GMT+9999', '15/01/2024 15:00 +0560', '15/01/2024 15:00 ABC'])(
    'rejects malformed complete fields %s', value => expect(parseDate(value)).toBeNull());
  it.each(['1', '200', '₹25', '14:30', '14:30:20', '120.50'])('keeps the date after %s', prefix => {
    const text = prefix + ' 15/07/2025 Grocery';
    expect(extractDateFromText(text)).toEqual(new Date(2025, 6, 15));
    expect(identifyStatementDateOrder(text)).toMatchObject({ kind: 'determined', order: 'DMY' });
  });
  it('requires independent dotted evidence and checks it for contradictions', () => {
    const supported = identifyStatementDateOrder('15.07.2025');
    expect(supported).toEqual({ kind: 'unknown', reason: 'no_usable_numeric_dates',
      dotted: { kind: 'determined', order: 'DMY', example: { source: '15.07.2025', normalized: '2025-07-15' } } });
    expect(isDateInterpretationUncertain('04.07.2025', supported)).toBe(false);
    expect(isDateInterpretationUncertain('04/07/2025', supported)).toBe(true);
    for (const text of ['31.02.2025', '15.07.2025\n07.16.2025', '07.16.2025\n15.07.2025']) {
      expect(isDateInterpretationUncertain('04.07.2025', identifyStatementDateOrder(text))).toBe(true);
    }
  });
  it('does not treat unrelated separators as evidence for dotted dates', () => {
    for (const anchor of ['07/15/2025', '15/07/2025']) {
      expect(isDateInterpretationUncertain('04.07.2025', identifyStatementDateOrder(anchor))).toBe(true);
    }
    expect(isDateInterpretationUncertain('15.07.2025', identifyStatementDateOrder(''))).toBe(false);
    expect(isDateInterpretationUncertain('05.05.2025', identifyStatementDateOrder(''))).toBe(false);
  });
  it('preserves the instant in normalized text and rejects impossible timestamps', () => {
    expect(extractDateFromText('posted 2025-04-07t12:00:00z')?.toISOString()).toBe('2025-04-07T12:00:00.000Z');
    expect(extractDateFromText('posted 2025-04-07t12:00:00+05:99')).toBeNull();
  });
});

describe('explicit date compatibility and source evidence', () => {
  it.each(['2024/01/15', '2024.01.15', '20240115', '2024-Jan-15', '2024 January 15',
    'Jan-15-2024', 'Jan/15/2024', '15.Jan.2024', 'January 15, 2024',
    'Mon, 15th Jan 2024', '15/01/2024 14:30:00', '15 01 2024', '2024 01 15'])('preserves complete calendar date %s', text => {
    expect(parseDate(text)).toEqual(new Date(2024, 0, 15));
    expect(extractDateFromText(text)).toEqual(new Date(2024, 0, 15));
    expect(extractAllDatesFromText(text)).toEqual([new Date(2024, 0, 15)]);
  });
  it.each(['0', '1', '2', '4', '9', '33', '2024', '01/2024', '18.0', '65.19', '433.25', '+ 25',
    '0 0 0', '9.0 33', '1\n1\n2024', 'not a date', '2024-02-30', '2023-Feb-29', '2024-Jan-32',
    '2024-01-15T25:00:00Z', '2024-01-15T12:61:00Z', '2024-01-15T12:30:00+05:99'])('rejects non-date or invalid complete date %s', text => {
    expect(parseDate(text)).toBeNull();
    expect(extractDateFromText(text)).toBeNull();
    expect(extractAllDatesFromText(text)).toEqual([]);
  });
  it.each([
    ['2024-01-15T12:30:45Z', '2024-01-15T12:30:45.000Z'],
    ['2024-01-15T12:30:45.123+05:30', '2024-01-15T07:00:45.123Z'],
    ['2024-01-15T12:30:45+0530', '2024-01-15T07:00:45.000Z'],
    ['2024-01-15T24:00:00Z', '2024-01-16T00:00:00.000Z'],
  ])('retains one complete timestamp and its instant: %s', (text, iso) => {
    expect(parseDate(text)?.toISOString()).toBe(iso);
    expect(extractAllDatesFromText(`Recorded ${text}; end` ).map(d => d.toISOString())).toEqual([iso]);
  });
  it('uses the numeric order for spaced dates, including detection', () => {
    expect(parseDate('05 06 2024', 'DMY')).toEqual(new Date(2024, 5, 5));
    expect(parseDate('05 06 2024', 'MDY')).toEqual(new Date(2024, 4, 6));
    expect(parseDate('01 15 2024')).toEqual(new Date(2024, 0, 15));
  });
  it('does not salvage invalid or embedded tokens, but finds a later independent date', () => {
    expect(extractAllDatesFromText('ID20240115XYZ ref12320240115999')).toEqual([]);
    expect(extractAllDatesFromText('invalid 2024-02-30; posted 2024-03-01')).toEqual([new Date(2024, 2, 1)]);
    expect(extractAllDatesFromText('posted 2024-Jan-15; value 16/01/2024')).toEqual([
      new Date(2024, 0, 15), new Date(2024, 0, 16),
    ]);
  });
  it('does not silently accept arbitrary trailing prose as a complete field', () => {
    expect(parseDate('15/01/2024 14:30:00 unrelated text')).toBeNull();
    expect(extractDateFromText('15/01/2024 14:30:00 unrelated text')).toEqual(new Date(2024, 0, 15));
  });
  it('preserves adjacent date ranges without accepting dates embedded in identifiers', () => {
    expect(extractAllDatesFromText('period 15/01/2024-16/01/2024')).toEqual([
      new Date(2024, 0, 15), new Date(2024, 0, 16),
    ]);
    expect(extractAllDatesFromText('REF15/01/2024-16/01/2024XYZ')).toEqual([]);
  });
});

describe('parseDate — standard formats', () => {
  it('parses ISO format YYYY-MM-DD', () => {
    const result = parseDate('2024-01-15');
    expect(result).toEqual(new Date(2024, 0, 15));
  });

  it('parses DD-Mon-YYYY', () => {
    const result = parseDate('15-Jan-2024');
    expect(result).toEqual(new Date(2024, 0, 15));
  });

  it('parses Mon DD YYYY', () => {
    const result = parseDate('Jan 15 2024');
    expect(result).toEqual(new Date(2024, 0, 15));
  });

  it('parses DD/MM/YYYY', () => {
    const result = parseDate('15/01/2024');
    expect(result).toEqual(new Date(2024, 0, 15));
  });

  it('parses DD.MM.YYYY', () => {
    const result = parseDate('15.01.2024');
    expect(result).toEqual(new Date(2024, 0, 15));
  });

  it('parses DD-MM-YYYY', () => {
    const result = parseDate('15-01-2024');
    expect(result).toEqual(new Date(2024, 0, 15));
  });

  it('parses compact YYYYMMDD', () => {
    const result = parseDate('20240115');
    expect(result).toEqual(new Date(2024, 0, 15));
  });
});

describe('parseDate — noise cleanup', () => {
  it('removes day-of-week prefix', () => {
    const result = parseDate('Mon, 15 Jan 2024');
    expect(result).toEqual(new Date(2024, 0, 15));
  });

  it('removes ordinal suffixes', () => {
    const result = parseDate('15th Jan 2024');
    expect(result).toEqual(new Date(2024, 0, 15));
  });

  it('removes trailing time component', () => {
    const result = parseDate('15/01/2024 14:30:00');
    expect(result).toEqual(new Date(2024, 0, 15));
  });
});

describe('parseDate — disambiguation', () => {
  it('interprets with DMY when first value > 12', () => {
    const result = parseDate('15/01/2024');
    expect(result).toEqual(new Date(2024, 0, 15));
  });

  it('interprets with MDY when second value > 12', () => {
    const result = parseDate('01/15/2024');
    expect(result).toEqual(new Date(2024, 0, 15));
  });

  it('uses DMY preference for ambiguous dates', () => {
    const result = parseDate('05/01/2024', 'DMY');
    expect(result).toEqual(new Date(2024, 0, 5));
  });

  it('uses MDY preference for ambiguous dates', () => {
    const result = parseDate('05/01/2024', 'MDY');
    expect(result).toEqual(new Date(2024, 4, 1));
  });
});

describe('parseDate — rejection', () => {
  it('returns null for overflow dates (Feb 30)', () => {
    expect(parseDate('30/02/2024')).toBeNull();
  });

  it('returns null for year < 1990', () => {
    expect(parseDate('15/01/1980')).toBeNull();
  });

  it('returns null for year > 2100', () => {
    expect(parseDate('15/01/2150')).toBeNull();
  });

  it('returns null for empty string', () => {
    expect(parseDate('')).toBeNull();
  });

  it('returns null for garbage input', () => {
    expect(parseDate('abcdef')).toBeNull();
  });
});

describe('parseDate — 2-digit years', () => {
  it('expands years < 50 to 20XX', () => {
    const result = parseDate('15/01/24');
    expect(result).toEqual(new Date(2024, 0, 15));
  });

  it('expands years >= 50 to 19XX but rejects if outside 1990-2100 range', () => {
    // expandYear converts 80 → 1980, but parseDate rejects year < 1990
    expect(parseDate('15/01/80')).toBeNull();
    // Year 95 → 1995 is within range
    const result = parseDate('15/01/95');
    expect(result).toEqual(new Date(1995, 0, 15));
  });
});

it('reports an empty statement without assuming a convention', () => {
  expect(identifyStatementDateOrder('')).toEqual({ kind: 'unknown', reason: 'no_usable_numeric_dates' });
});

describe('extractDateFromText', () => {
  it('extracts date from mixed content', () => {
    const result = extractDateFromText('Transaction on 15/01/2024');
    expect(result).toEqual(new Date(2024, 0, 15));
  });

  it('returns null when no date present', () => {
    expect(extractDateFromText('No date here')).toBeNull();
  });
});

describe('parseDate — YYYY.MM.DD pattern', () => {
  it('parses YYYY.MM.DD (European dot-separated)', () => {
    const result = parseDate('2024.01.15');
    expect(result).toEqual(new Date(2024, 0, 15));
  });
});

describe('parseDate — DD.MM.YY pattern', () => {
  it('parses DD.MM.YY with 2-digit year', () => {
    const result = parseDate('15.01.24');
    expect(result).toEqual(new Date(2024, 0, 15));
  });
});

describe('parseDate — detected order does not override unambiguous dates', () => {
  it('parses 29/02/2024 as unambiguous DMY regardless of MDY preference', () => {
    // a=29 > 12, b=2 <= 12 → unambiguous DMY. Detected order is irrelevant.
    const result = parseDate('29/02/2024', 'MDY');
    expect(result).toEqual(new Date(2024, 1, 29));
  });

  it('parses 02/29/2024 as unambiguous MDY regardless of DMY preference', () => {
    // b=29 > 12, a=2 <= 12 → unambiguous MDY. Detected order is irrelevant.
    const result = parseDate('02/29/2024', 'DMY');
    expect(result).toEqual(new Date(2024, 1, 29));
  });
});

describe('parseDate — explicit year-first named-month compatibility', () => {
  it('preserves the format previously handled by native fallback', () => {
    const result = parseDate('2024-Jan-15');
    expect(result).not.toBeNull();
    expect(result!.getFullYear()).toBe(2024);
    expect(result!.getMonth()).toBe(0);
    expect(result!.getDate()).toBe(15);
  });
});

describe('excelSerialToDate', () => {
  it.each([false, true])('preserves the calendar day and local midnight with date1904=%s', date1904 => {
    expect(excelSerialToDate(date1904 ? 43889 : 45351, date1904)).toEqual(new Date(2024, 1, 29));
    expect(excelSerialToDate((date1904 ? 44377 : 45839) + 0.99, date1904)).toEqual(new Date(2025, 6, 1));
    expect(excelSerialToDate(date1904 ? 44195 : 45657, date1904)).toEqual(new Date(2024, 11, 31));
    expect(excelSerialToDate(date1904 ? 44196 : 45658, date1904)).toEqual(new Date(2025, 0, 1));
  });

  it.each([false, true])('rejects non-finite and unsupported serials with date1904=%s', date1904 => {
    for (const serial of [NaN, Infinity, -Infinity, -1, 0, 100001]) expect(excelSerialToDate(serial, date1904)).toBeNull();
    expect(excelSerialToDate(date1904 ? 31411 : 32873, date1904)).toBeNull();
    expect(excelSerialToDate(date1904 ? 71954 : 73416, date1904)).toBeNull();
    expect(excelSerialToDate(date1904 ? 31412 : 32874, date1904)).toEqual(new Date(1990, 0, 1));
    expect(excelSerialToDate(date1904 ? 71953 : 73415, date1904)).toEqual(new Date(2100, 11, 31));
  });

  it('converts valid serial (45306 → Jan 15, 2024)', () => {
    const result = excelSerialToDate(45306);
    expect(result).not.toBeNull();
    expect(result!.getFullYear()).toBe(2024);
    expect(result!.getMonth()).toBe(0); // January
    expect(result!.getDate()).toBe(15);
  });

  it('rejects serial 60 (Feb 29 1900) because year < 1990', () => {
    // The Lotus bug date is rejected by the year range check
    expect(excelSerialToDate(60)).toBeNull();
  });

  it('converts a serial within the valid year range', () => {
    // Serial for ~2024-06-01 (roughly)
    const result = excelSerialToDate(45444);
    expect(result).not.toBeNull();
    expect(result!.getFullYear()).toBeGreaterThanOrEqual(1990);
    expect(result!.getFullYear()).toBeLessThanOrEqual(2100);
  });

  it('returns null for serial 0', () => {
    expect(excelSerialToDate(0)).toBeNull();
  });

  it('returns null for serial > 100000', () => {
    expect(excelSerialToDate(100001)).toBeNull();
  });
});

describe('parseDate — unambiguous dates with invalid day/month combinations', () => {
  it('returns null for Feb 29 in non-leap year (unambiguous DMY)', () => {
    // a=29 > 12 → unambiguous DMY path. Feb 29 2023 doesn't exist → null.
    const result = parseDate('29/02/2023', 'DMY');
    expect(result).toBeNull();
  });

  it('parses 31/01/2024 as unambiguous DMY regardless of MDY preference', () => {
    // a=31 > 12 → unambiguous DMY path. Jan 31 is valid.
    const result = parseDate('31/01/2024', 'MDY');
    expect(result).toEqual(new Date(2024, 0, 31));
  });
});

describe('parseDate — native fallback overflow protection', () => {
  it('rejects "30 Feb 2024" (month name with invalid day)', () => {
    expect(parseDate('30 Feb 2024')).toBeNull();
  });

  it('rejects "25-13-15" — month 13 is invalid regardless of DMY/YY-MM-DD interpretation', () => {
    expect(parseDate('25-13-15')).toBeNull();
  });

  it('rejects "32-01-15" — native fallback blocked for pattern-matched strings', () => {
    expect(parseDate('32-01-15')).toBeNull();
  });

  it('rejects "2024-02-30" (ISO with overflow)', () => {
    expect(parseDate('2024-02-30')).toBeNull();
  });
});

describe('DATE_MONTH_SEP', () => {
  it('matches yearless day-month cells and rejects number shapes', () => {
    expect(DATE_MONTH_SEP.test('01-Jan')).toBe(true);
    expect(DATE_MONTH_SEP.test('04 Oct')).toBe(true);
    expect(DATE_MONTH_SEP.test('01-Jan-2024')).toBe(true);
    expect(DATE_MONTH_SEP.test('18.0')).toBe(false);
    expect(DATE_MONTH_SEP.test('49,154.62')).toBe(false);
    expect(DATE_MONTH_SEP.test('12.35')).toBe(false);
  });
});
