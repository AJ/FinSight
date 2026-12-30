import { describe, it, expect } from 'vitest';
import { groupIntoLines } from '@/lib/parsers/extraction/lineGrouper';
import { detectTableRegions } from '@/lib/parsers/extraction/tableDetector';
import { buildColumnSchemas } from '@/lib/parsers/extraction/schemaBuilder';
import { assignColumns } from '@/lib/parsers/extraction/columnAssigner';
import { buildTransactionRows, splitMergedLines } from '@/lib/parsers/extraction/rowBuilder';
import { formatOutputWithSegments } from '@/lib/parsers/extraction/outputFormatter';
import { normalizeStatementWithLineMap } from '@/lib/parsers/normalization';
import { formatCreditCardTransactionInput } from '@/lib/parsers/lineNumbering';
import { geometryHeaderForChunk } from '@/lib/parsers/chunkHeaderInjection';
import type { RawTextItem } from '@/lib/parsers/extraction/extractionTypes';

function item(text: string, x: number, y: number, page: number = 1, right?: number): RawTextItem {
  return { text, x, right: right ?? x + text.length * 6, y, page, height: 9 };
}

describe('Pipeline integration', () => {
  it.each([
    { glyph: 'C', sign: '+', number: '304.00' },
    { glyph: '€', sign: '+', number: '304,00' },
    { glyph: '', sign: '-', number: '304.00' },
    { glyph: 'C', sign: '+', number: '304.00', competingAmount: true },
    { glyph: 'C', sign: '+', number: '304.00', signHeader: 'Indicator' },
    { glyph: 'C', sign: '+', number: '304.00', signY: 110 },
    { glyph: 'C', sign: '+', number: '304.00', amountHeader: 'Balance' },
  ])('preserves sign, reward and amount cells in the numbered request (%j)', ({
    glyph, sign, number, competingAmount, signHeader, signY = 112, amountHeader = 'AMOUNT',
  }) => {
    // Use the captured starting positions with controlled text widths.
    const items = [
      item('Date', 26, 152, 2, 77), item('Description', 136, 152, 2, 248),
      item('Rewards', 429, 152, 2, 458), item(amountHeader, 530, 152, 2, 557),
      ...(signHeader ? [item(signHeader, 521, 152, 2, 526)] : []),
      ...[138, 125, 112, 99].flatMap((y, index) => [
        item('20/10/2025', 26, y, 2, 80), item('Merchant', 136, y, 2, 190),
        item(index % 2 === 0 ? '-10' : '+ 10', 437, y, 2, 451),
        ...(competingAmount ? [item('40.72', 501, y, 2, 518)] : []),
        ...(index % 2 === 0 ? [item(sign, glyph ? 521 : 528, y === 112 ? signY : y, 2, glyph ? 526 : 532)] : []),
        ...(glyph ? [item(glyph, 528, y, 2, 532)] : []),
        item(index === 2 ? number : '304.00', 533, y, 2, 557),
      ]),
    ];
    const lines = groupIntoLines(items);
    const { proseRegions, schemas, assignedLines } = detectTableRegions(lines);
    const { rows, postTableLines } = buildTransactionRows(splitMergedLines(assignedLines, schemas), schemas);
    const formatted = formatOutputWithSegments({ rows, proseRegions, allLines: lines, schemas, postTableLines });
    const normalized = normalizeStatementWithLineMap(formatted.text);
    const sourceIndexes = formatted.rowSegments.filter(s => !s.isHeader)
      .map(s => normalized.lineMap[s.lineIndex]!);
    expect(sourceIndexes).toEqual([1, 2, 3, 4]);
    const request = formatCreditCardTransactionInput(normalized.text, [{
      headerLineIndex: 0, dataRowLineIndexes: sourceIndexes, columns: schemas[0].columns,
    }]).split('\n');

    // The same coordinates could represent an independent status marker.
    // Check the complete cells, including the empty sign slot on purchases.
    const cells = (index: number) => request[index].split('||').slice(1).map(cell =>
      JSON.parse(cell.slice(cell.indexOf(' ') + 1)));
    expect(request).toHaveLength(5);
    expect(cells(0)).toEqual(['Date', 'Description', 'Rewards', ...(competingAmount ? [''] : []),
      signHeader ?? '', ...(glyph ? [''] : []), amountHeader]);
    for (const line of [1, 2, 3, 4]) {
      const signed = line % 2 === 1;
      const expected = ['20/10/2025', 'Merchant', signed ? '-10' : '+ 10',
        ...(competingAmount ? ['40.72'] : []), signed ? sign : '', ...(glyph ? [glyph] : []),
        line === 3 ? number : '304.00'];
      expect(normalized.text.split('\n')[line]).toBe(expected.join('||'));
      expect(request[line].split('||')[0]).toBe(String(line + 1));
      expect(cells(line)).toEqual(expected);
    }
  });

  it('documents preserved second-header text that is absent from late-chunk header context', () => {
    // Controlled geometry, not the user's PDF coordinates. Exercise the real
    // geometry/formatting functions without a PDF or network mock.
    const items = [
      item('Date', 10, 150, 1, 80), item('Description', 150, 150, 1, 240), item('Amount (in INR)', 600, 150, 1, 700),
      item('Points', 450, 140, 1, 490),
      item('15/07/2025', 10, 120, 1, 80), item('MERCHANT A', 150, 120, 1, 240),
      item('$11.40', 330, 120, 1, 390), item('30', 450, 120, 1, 490), item('979.68', 600, 120, 1, 700),
      item('16/07/2025', 10, 100, 1, 80), item('MERCHANT B', 150, 100, 1, 240),
      item('$31.08', 330, 100, 1, 390), item('85', 450, 100, 1, 490), item('2693.29', 600, 100, 1, 700),
    ];
    const lines = groupIntoLines(items);
    const { tableRegions, proseRegions } = detectTableRegions(lines);
    expect(tableRegions).toHaveLength(1);
    const schemas = buildColumnSchemas(lines, tableRegions);
    const { rows, postTableLines } = buildTransactionRows(assignColumns(lines, tableRegions, schemas), schemas);
    const formatted = formatOutputWithSegments({ rows, proseRegions, allLines: lines, schemas, postTableLines });
    expect(formatted.text).toContain('Points');
    const headerSegments = formatted.rowSegments.filter(segment => segment.isHeader);
    expect(headerSegments).toHaveLength(1);
    const pointsIndex = formatted.text.split('\n').findIndex(value => value.includes('Points'));
    expect(pointsIndex).toBeGreaterThanOrEqual(0);
    expect(formatted.rowSegments.find(segment => segment.lineIndex === pointsIndex)?.isHeader).toBe(false);
    const normalized = normalizeStatementWithLineMap(formatted.text);
    expect(normalized.text).toContain('Points');
    const headerLineIndex = normalized.lineMap[headerSegments[0].lineIndex];
    expect(typeof headerLineIndex).toBe('number');
    if (typeof headerLineIndex !== 'number') throw new Error('Missing header provenance');
    const dataRowLineIndexes = formatted.rowSegments.filter(segment => !segment.isHeader)
      .map(segment => normalized.lineMap[segment.lineIndex]).filter((value): value is number => typeof value === 'number');
    const tables = [{ headerLineIndex, dataRowLineIndexes,
      columns: schemas[0].columns.map(column => ({ headerText: column.headerText, type: column.type })) }];
    const fullRequest = formatCreditCardTransactionInput(normalized.text, tables);
    expect(fullRequest).toContain('Points');
    const source = fullRequest.split('\n');
    const lateIndex = source.findIndex(value => value.includes('MERCHANT B'));
    expect(lateIndex).toBeGreaterThan(headerLineIndex);
    const repeatedHeader = geometryHeaderForChunk({ startLine: lateIndex, endLine: lateIndex }, tables, source);
    expect(repeatedHeader).toContain('Amount (in INR)');
    expect(repeatedHeader).not.toContain('Points');
    expect(`${repeatedHeader}\n${source[lateIndex]}`).not.toContain('Points');
    // This characterizes a current omission, not an accepted correctness rule.
    // Future fixes must change the late-chunk expectation rather than bless it.
  });
  it('keeps the foreign amount and points separate from a single transaction’s billed amount', () => {
    const items = [
      item('Date', 10, 120, 3, 65), item('Description', 150, 120, 3, 230),
      item('Points', 350, 120, 3, 375), item('Amount', 400, 120, 3, 440),
      item('02/09/2025', 10, 80, 3, 70), item('Merchant', 150, 80, 3, 230),
      item('$9.65', 300, 80, 3, 330), item('25', 350, 80, 3, 375), item('852.58', 400, 80, 3, 440),
      item('reference first part', 150, 70, 3, 260), item('reference second part', 150, 60, 3, 270),
    ];
    const lines = groupIntoLines(items);
    const { tableRegions, proseRegions } = detectTableRegions(lines);
    expect(tableRegions).toHaveLength(1);
    const schemas = buildColumnSchemas(lines, tableRegions);
    const { rows, postTableLines } = buildTransactionRows(assignColumns(lines, tableRegions, schemas), schemas);
    const transaction = rows.find(row => row.columnValues.includes('852.58'))!;
    const amountIndex = schemas[0].columns.findIndex(c => c.type === 'amount');
    const descriptionIndex = schemas[0].columns.findIndex(c => c.type === 'description');
    expect(transaction.columnValues[amountIndex]).toBe('852.58');
    expect(transaction.columnValues[descriptionIndex]).toBe('Merchant reference first part reference second part');
    expect(transaction.columnValues).toContain('$9.65');
    expect(transaction.columnValues).toContain('25');
    const output = formatOutputWithSegments({ rows, proseRegions, allLines: lines, schemas, postTableLines }).text;
    expect(output).toContain('||852.58');
    expect(output).toContain('||$9.65||');
  });
  it.each(['below', 'above', 'both'])('preserves a single transaction with description wrapping %s its date and amount', position => {
    const items = [
      item('Date', 10, 120, 3, 65), item('Description', 150, 120, 3, 230), item('Amount', 400, 120, 3, 440),
      item('02/09/2025', 10, 80, 3, 70), item('852.58', 400, 80, 3, 440),
    ];
    if (position !== 'above') items.push(item('Merchant', 150, 80, 3, 230), item('continued reference', 150, 70, 3, 250));
    if (position !== 'below') items.push(item('Description first line', 150, 90, 3, 270));
    if (position === 'above') items.push(item('continued reference', 150, 70, 3, 250));
    const lines = groupIntoLines(items);
    const { tableRegions, proseRegions } = detectTableRegions(lines);
    expect(tableRegions).toHaveLength(1);
    const schemas = buildColumnSchemas(lines, tableRegions);
    const { rows, postTableLines } = buildTransactionRows(assignColumns(lines, tableRegions, schemas), schemas);
    const transaction = rows.find(row => row.columnValues.includes('852.58'))!;
    const descriptionIndex = schemas[0].columns.findIndex(c => c.type === 'description');
    expect(transaction.columnValues[descriptionIndex]).toBe(position === 'below'
      ? 'Merchant continued reference' : position === 'above'
        ? 'Description first line continued reference' : 'Description first line Merchant continued reference');
    expect(transaction.columnValues[schemas[0].dateColumnIndex]).toBe('02/09/2025');
    expect(rows.filter(row => row.columnValues.includes('852.58'))).toHaveLength(1);
    const output = formatOutputWithSegments({ rows, proseRegions, allLines: lines, schemas, postTableLines }).text;
    expect(output).toContain(transaction.columnValues[descriptionIndex]);
    expect(output).toContain('||852.58');
  });
  it.each([0, 300])('accepts a date extending left of its header and preserves billed/foreign amounts (shift %i)', shift => {
    // Reported failure geometry: date starts left of the centred header but
    // overlaps it. Unlabelled foreign amount and points are not billed amount.
    const items = [
      item('Date', 48, 819, 3, 68),
      item('Transaction Description', 110, 819, 3, 214),
      item('Amount (in Rs.)', 515, 819, 3, 582),
      item('null', 12, 779, 3, 24),
      item('02/09/2025 11:18:42', 27, 779, 3, 95),
      item('Merchant reference', 107, 779, 3, 258),
      item('USD 9.65', 387, 779, 3, 420),
      item('25', 466, 779, 3, 474),
      item('852.58', 542, 779, 3, 564),
      item('continued reference', 107, 769, 3, 258),
      item('reference ending', 107, 759, 3, 258),
    ].map(value => ({ ...value, x: value.x + shift, right: value.right + shift, height: 8 }));
    const lines = groupIntoLines(items);
    const { tableRegions, proseRegions } = detectTableRegions(lines);
    expect(tableRegions).toHaveLength(1);
    const schemas = buildColumnSchemas(lines, tableRegions);
    const assigned = assignColumns(lines, tableRegions, schemas);
    const { rows, postTableLines } = buildTransactionRows(assigned, schemas);
    const amountIndex = schemas[0].columns.findIndex(column => column.type === 'amount');
    const descriptionIndex = schemas[0].columns.findIndex(column => column.type === 'description');
    const transaction = rows.find(row => row.columnValues[amountIndex] === '852.58')!;
    expect(transaction).toBeDefined();
    expect(rows).toHaveLength(2); // Header and one complete logical transaction.
    expect(transaction.columnValues[schemas[0].dateColumnIndex]).toBe('02/09/2025 11:18:42');
    expect(transaction.columnValues[descriptionIndex]).toBe('Merchant reference continued reference reference ending');
    const foreignIndex = transaction.columnValues.indexOf('USD 9.65');
    expect(foreignIndex).toBeGreaterThanOrEqual(0);
    expect(foreignIndex).not.toBe(amountIndex);
    expect(schemas[0].columns[foreignIndex].type).toBe('unknown');
    expect(transaction.columnValues).toContain('25');
    expect(transaction.columnValues).toContain('null'); // Do not silently delete source artefacts.
    const output = formatOutputWithSegments({ rows, proseRegions, allLines: lines, schemas, postTableLines }).text;
    expect(output).toContain('||852.58');
    expect(output).toContain('USD 9.65||25');
  });
  it('keeps wrapped transaction cells separate when later summaries contain counts and state codes', () => {
    const items = [
      item('Date', 10, 400, 1, 65), item('Description', 90, 400, 1, 200), item('Amount', 340, 400, 1, 390),
      item('18/11/2025', 10, 380, 1, 65), item('Merchant Alpha', 90, 380, 1, 200), item('100.00', 340, 380, 1, 390),
      item('Reference continuation', 90, 374, 1, 220),
      item('19/11/2025', 10, 360, 1, 65), item('Merchant Beta', 90, 360, 1, 200), item('200.00', 340, 360, 1, 390),
      item('GST Summary', 90, 340, 1, 200), item('65.19', 340, 330, 1, 390), item('0', 250, 330, 1, 260),
      ...Array.from({ length: 17 }, (_, i) => item('Explanatory text', 90, 320 - i * 10, 1, 200)),
      item('GST State Code', 90, 150, 1, 200), item('33', 340, 150, 1, 360),
    ];
    const lines = groupIntoLines(items);
    const { tableRegions, proseRegions } = detectTableRegions(lines);
    expect(tableRegions).toHaveLength(1);
    const schemas = buildColumnSchemas(lines, tableRegions);
    const assigned = assignColumns(lines, tableRegions, schemas);
    const { rows, postTableLines } = buildTransactionRows(assigned, schemas);
    expect(rows).toHaveLength(3); // One header and two transactions; no summaries promoted to rows.
    const alpha = rows.find(row => row.columnValues.some(value => value.includes('Merchant Alpha')));
    expect(alpha?.columnValues.some(value => value === 'Merchant Alpha Reference continuation')).toBe(true);
    expect(alpha?.columnValues.some(value => value === '100.00')).toBe(true);
    expect(rows.flatMap(row => row.columnValues).join(' ')).not.toContain('GST Summary');
    const output = formatOutputWithSegments({ rows, proseRegions, allLines: lines, schemas, postTableLines }).text;
    expect(output).toContain('||');
    expect(output).toContain('GST Summary');
    expect(output).toContain('GST State Code');
    expect(output).toContain('33'); // Preserved source text, not an invented date or discarded line.
  });
  it('processes a simple table through all stages', () => {
    const items: RawTextItem[] = [
      item('Date', 10, 100, 1, 40),
      item('Description', 50, 100, 1, 140),
      item('Amount', 150, 100, 1, 200),
      item('01-Jan', 10, 80, 1, 40),
      item('Amazon', 50, 80, 1, 90),
      item('500.00', 150, 80, 1, 200),
      item('02-Jan', 10, 60, 1, 40),
      item('Groceries', 50, 60, 1, 110),
      item('200.00', 150, 60, 1, 200),
    ];

    const lines = groupIntoLines(items);
    expect(lines).toHaveLength(3);

    const { tableRegions, proseRegions } = detectTableRegions(lines);
    expect(tableRegions).toHaveLength(1);
    expect(proseRegions).toHaveLength(0);

    const schemas = buildColumnSchemas(lines, tableRegions);
    expect(schemas).toHaveLength(1);
    expect(schemas[0].columns).toHaveLength(3);
    expect(schemas[0].dateColumnIndex).toBe(0);

    const assigned = assignColumns(lines, tableRegions, schemas);
    expect(assigned).toHaveLength(3); // header + 2 data rows

    const { rows } = buildTransactionRows(assigned, schemas);
    expect(rows).toHaveLength(3); // header + 2 data rows

    const output = formatOutputWithSegments({ rows, proseRegions, allLines: lines, schemas }).text;
    expect(output).toContain('||');
    expect(output).toContain('Date||Description||Amount');
    expect(output).toContain('Amazon');
  });

  it('processes a table with mixed column alignment through all stages', () => {
    const items: RawTextItem[] = [
      item('Date', 10, 100, 1, 40),
      item('Description', 50, 100, 1, 140),
      item('Debit', 200, 100, 1, 230),
      item('Credit', 300, 100, 1, 330),
      item('01-Jan', 10, 80, 1, 40),
      item('Amazon', 50, 80, 1, 90),
      item('500.00', 175, 80, 1, 230),
      item('02-Jan', 10, 60, 1, 40),
      item('Salary', 50, 60, 1, 85),
      item('50000.00', 245, 60, 1, 330),
    ];

    const lines = groupIntoLines(items);
    const { tableRegions, proseRegions } = detectTableRegions(lines);
    const schemas = buildColumnSchemas(lines, tableRegions);
    const assigned = assignColumns(lines, tableRegions, schemas);
    const { rows } = buildTransactionRows(assigned, schemas);
    const output = formatOutputWithSegments({ rows, proseRegions, allLines: lines, schemas }).text;

    expect(rows).toHaveLength(3); // header + 2 data rows
    expect(output).toContain('Date||Description||Debit||Credit');
    expect(output).toContain('500.00');
    expect(output).toContain('50000.00');
  });

  it('produces empty output from empty items', () => {
    const lines = groupIntoLines([]);
    const { tableRegions, proseRegions } = detectTableRegions(lines);
    const schemas = buildColumnSchemas(lines, tableRegions);
    const assigned = assignColumns(lines, tableRegions, schemas);
    const { rows } = buildTransactionRows(assigned, schemas);
    const output = formatOutputWithSegments({ rows, proseRegions, allLines: lines, schemas }).text;
    expect(output).toBe('');
  });

  it('handles all-prose input with no table headers', () => {
    const items: RawTextItem[] = [
      item('Bank Statement', 10, 100, 1),
      item('Account: 12345', 10, 80, 1),
      item('Total: 50,000.00', 10, 60, 1),
    ];
    const lines = groupIntoLines(items);
    const { tableRegions, proseRegions } = detectTableRegions(lines);
    expect(tableRegions).toHaveLength(0);
    expect(proseRegions).toHaveLength(1);

    const schemas = buildColumnSchemas(lines, tableRegions);
    const assigned = assignColumns(lines, tableRegions, schemas);
    const { rows } = buildTransactionRows(assigned, schemas);
    const output = formatOutputWithSegments({ rows, proseRegions, allLines: lines, schemas }).text;
    expect(output).toContain('Bank Statement');
    expect(output).toContain('Account: 12345');
    expect(output).not.toContain('||');
  });

  it('reassembles wrapped rows into single columned rows through all stages', () => {
    const items: RawTextItem[] = [
      item('DATE & TIME', 10, 100, 1, 60),
      item('TRANSACTION DESCRIPTION', 90, 100, 1, 200),
      item('AMOUNT (IN ₹)', 340, 100, 1, 420),
      // Row 1 — description wraps around the date+amount line
      item('URBAN COMPANY LIMITED', 90, 84, 1, 180),
      item('04/10/2025 00:00', 10, 78, 1, 60),
      item('304.00', 340, 78, 1, 380),
      item('GURUGRAM IN', 90, 72, 1, 140),
      // Row 2 — unwrapped
      item('05/10/2025 00:00', 10, 60, 1, 60),
      item('SWIGGY ORDER', 90, 60, 1, 150),
      item('499.00', 340, 60, 1, 380),
    ];

    const lines = groupIntoLines(items);
    const { tableRegions } = detectTableRegions(lines);
    expect(tableRegions).toHaveLength(1);

    const schemas = buildColumnSchemas(lines, tableRegions);
    const assigned = assignColumns(lines, tableRegions, schemas);
    const { rows } = buildTransactionRows(assigned, schemas);
    const output = formatOutputWithSegments({ rows, proseRegions: [], allLines: lines, schemas }).text;

    // header + 2 transactions — the wrapped row must be ONE row
    expect(rows).toHaveLength(3);
    const wrapped = rows.find(r =>
      r.columnValues.some(v => v.includes('URBAN COMPANY LIMITED')),
    );
    expect(wrapped).toBeDefined();
    expect(
      wrapped!.columnValues.some(v => v.includes('GURUGRAM IN')),
      'the wrapped second description line must be merged into the same row',
    ).toBe(true);
    expect(output).toContain('||');
    expect(output).toContain('04/10/2025 00:00');
  });

});
