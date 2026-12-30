import { describe, expect, it } from 'vitest';
import { readTransactionOmissions, unresolvedTransactionOmissions } from '@/lib/parsers/transactionOmissions';

const rawText = '2025-11-03 Second merchant 200.00';
const omission = { reason: 'amount unclear', rawText };
const row = { date: '2025-11-03', description: 'Second merchant', amount: 200, type: 'debit' as const, sourceLine: 2 };
const source = `1||2025-11-02 First merchant 100.00\n2||${rawText}`;

describe('reported transaction omissions', () => {
  it('cannot detect the supplied cashback when the model reports no omissions and returns no rows', () => {
    const text = '39||04/07/2025||||Global Value_Cash Back (Ref# ST000000000000000000001)||||117.30 Cr';
    const metadata = readTransactionOmissions({ droppedTransactions: [] });
    // Characterizes the current detection gap. An empty result does not prove completeness.
    expect(unresolvedTransactionOmissions(metadata.omissions, [], text)).toEqual([]);
  });
  it('cannot detect a silently skipped purchase between returned source references', () => {
    const text = [
      '80||18/10/2025||Other merchant||231.00',
      '81||19/10/2025 20:58||||SYNTHETIC STORE||||||||C||518.00||l',
      '82||20/10/2025||Another merchant||895.00',
    ].join('\n');
    const returned = [
      { date: '2025-10-18', description: 'Other merchant', amount: 231, type: 'debit' as const, sourceLine: 80 },
      { date: '2025-10-20', description: 'Another merchant', amount: 895, type: 'debit' as const, sourceLine: 82 },
    ];
    // Surrounding rows are controlled examples; the omitted row keeps the captured layout.
    expect(unresolvedTransactionOmissions([], returned, text)).toEqual([]);
  });
  it('retains an explicit omission without storing its raw text', () => {
    const result = unresolvedTransactionOmissions([omission], [], source);
    expect(result).toEqual([{ location: 'PDF source line 2', reason: expect.stringContaining('amount unclear') }]);
    expect(JSON.stringify(result)).not.toContain('Second merchant');
  });
  it('clears a uniquely source-backed replacement after retry or overlap recovery', () => {
    expect(unresolvedTransactionOmissions([omission], [row], source)).toEqual([]);
  });
  it.each([
    { ...row, sourceLine: undefined }, { ...row, sourceLine: 1 },
    { ...row, amount: 20 }, { ...row, date: '2025-11-02' },
    { ...row, description: 'Unrelated merchant' },
  ])('does not clear an omission with mismatching replacement evidence: %j', replacement => {
    expect(unresolvedTransactionOmissions([omission], [replacement], source)).toHaveLength(1);
  });
  it('does not guess identity from repeated identical source rows', () => {
    expect(unresolvedTransactionOmissions([omission], [row], `${source}\n3||${rawText}`)).toHaveLength(1);
  });
  it('does not trust an incorrect source-line echo on the omission report', () => {
    expect(unresolvedTransactionOmissions([{ ...omission, sourceLine: 1 }], [row], source)).toHaveLength(1);
  });
  it('deduplicates reports without claiming an exact missing transaction count', () => {
    expect(unresolvedTransactionOmissions([omission, omission], [], source)).toHaveLength(1);
  });
  it.each([undefined, null, {}, { totalCount: 999 }, { droppedTransactions: [] },
    { excludedNonTransactions: [{ reason: 'header', rawText: 'Date Description Amount' }] }])(
    'does not invent omissions from counts, absent metadata or non-transaction exclusions: %j', metadata => {
      expect(readTransactionOmissions(metadata).omissions).toEqual([]);
    });
  it.each([false, 'bad', { droppedTransactions: 'bad' }, { droppedTransactions: [null, {}] }])(
    'warns about malformed metadata without fabricating a transaction: %j', metadata => {
      const result = readTransactionOmissions(metadata);
      expect(result.omissions).toEqual([]);
      expect(result.warnings).toHaveLength(1);
    });
  it('retains a genuine report even when another metadata entry is malformed', () => {
    expect(readTransactionOmissions({ droppedTransactions: [omission, {}] }).omissions).toEqual([omission]);
  });
  it('uses statement date-order evidence when checking a recovered source row', () => {
    const text = '1||11/20/2025 Other merchant 10.00\n2||11/03/2025 Second merchant 200.00';
    expect(unresolvedTransactionOmissions([{ reason: 'unclear', rawText: '11/03/2025 Second merchant 200.00' }], [row], text)).toEqual([]);
  });
});

describe('recovery requires a supported transaction date', () => {
  it.each([
    ['11 20 2025', '11 03 2025', '2025-11-03', 0],
    ['11 20 2025', '11 03 2025', '2025-03-11', 1],
    ['20.11.2025', '03.11.2025', '2025-11-03', 0],
    ['20.11.2025', '03.11.2025', '2025-03-11', 1],
    ['11/20/2025', '11.03.2025', '2025-03-11', 1],
    ['20/11/2025\n11/20/2025', '11/03/2025', '2025-03-11', 1],
    ['', '11/03/2025', '2025-03-11', 1],
    ['', '15/03/2025', '2025-03-15', 0],
  ] as const)('checks %s and %s against %s', (anchor, printed, date, remaining) => {
    const rawText = printed + ' Second merchant 200.00';
    expect(unresolvedTransactionOmissions([{ ...omission, rawText }], [{ ...row, date }],
      '1||' + anchor + '\n2||' + rawText)).toHaveLength(remaining);
  });
});

describe('evidence for a recovered transaction', () => {
  function check(text: string, amount: number, description = 'Books', localCurrency?: string) {
    return unresolvedTransactionOmissions([{ ...omission, rawText: text }],
      [{ ...row, amount, description, localCurrency }], '2||' + text);
  }

  it.each([
    ['INR', '50.50', 50.49, 1], ['INR', '50.50', 50.5, 0],
    ['KWD', '50.501', 50.502, 1], ['KWD', '50.501', 50.501, 0],
    ['JPY', '50', 50, 0], ['JPY', '50.5', 50.5, 1], ['JPY', '50', 51, 1],
  ] as const)('checks %s %s against %s', (currency, printed, amount, remaining) => {
    expect(check('2025-11-03 Books ' + printed, amount, 'Books', currency)).toHaveLength(remaining);
  });

  it.each([
    ['Books Order 57 50.50', 57, 'Books'],
    ['Books Order 57 50.50', 50.5, 'Books'],
    ['Books||50.50||800', 800, 'Books'],
    ['Bookstore 50.50', 50.5, 'Books'],
    ['Merchant 123 50.50', 50.5, 'Merchant 1'],
    ['Books 2025-11-05 50.50', 50.5, 'Books'],
    ['Books 11/05/2025 50.50', 50.5, 'Books'],
    ['Books 50.50', 50.5, '50.50'],
  ] as const)('does not rely on ambiguous or unrelated evidence in %s for %s', (text, amount, name) => {
    expect(check('2025-11-03 ' + text, amount, name)).toHaveLength(1);
  });

  it('retains complete words and non-Latin merchant names', () => {
    expect(check('2025-11-03 東京 Books Online 50.50', 50.5, '東京 Books')).toEqual([]);
    expect(check('2025-11-03 東京書店 50.50', 50.5, '東京')).toHaveLength(1);
  });

  it.each([undefined, 2])('rejects a conflicting numbered echo with sourceLine %s', sourceLine => {
    expect(unresolvedTransactionOmissions([{ ...omission, rawText: '99||' + rawText, sourceLine }],
      [row], source)).toHaveLength(1);
  });

  it.each([0, -1, 2.5, null, '2', '3'])('retains an omission with malformed line %j', sourceLine => {
    const result = readTransactionOmissions({ droppedTransactions: [{ ...omission, sourceLine }] });
    expect(result.warnings).toHaveLength(1);
    expect(unresolvedTransactionOmissions(result.omissions, [row], source)).toHaveLength(1);
  });

  it('requires one extracted candidate for the line', () => {
    expect(unresolvedTransactionOmissions([omission], [row, row], source)).toHaveLength(1);
  });

  it('checks plain text following a table on its own evidence', () => {
    const header = '1||Date||Description||Amount\n2||';
    expect(unresolvedTransactionOmissions([omission], [row], header + rawText)).toEqual([]);
    const extra = rawText + ' 800';
    expect(unresolvedTransactionOmissions([{ ...omission, rawText: extra }],
      [{ ...row, amount: 800 }], header + extra)).toHaveLength(1);
  });

  it('does not shift a reference into a missing amount column', () => {
    const text = '2025-11-03||Second merchant||200';
    const shifted = '1||Date||Description||Amount||Reference\n2||' + text;
    expect(unresolvedTransactionOmissions([{ ...omission, rawText: text }], [row], shifted)).toHaveLength(1);
  });

  it('uses the only populated cell when PDF layout pads a complete narration', () => {
    const header = '1||[1] "Date"||[2] "Description"||[3] "Amount"||[4] "Balance"\n';
    for (const [suffix, failures] of [['', 0], [' 800', 1]] as const) {
      const printed = '2||[1] "' + rawText + suffix + '"||[2] ""';
      expect(unresolvedTransactionOmissions([{ ...omission, rawText: printed }], [row], header + printed))
        .toHaveLength(failures);
    }
  });
});
