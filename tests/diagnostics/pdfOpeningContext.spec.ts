import { describe, it, expect } from 'vitest';
import { detectTableRegions } from '@/lib/parsers/extraction/tableDetector';
import { isAnchorLine } from '@/lib/parsers/extraction/schemaBuilder';
import type { Line, RawTextItem } from '@/lib/parsers/extraction/extractionTypes';

function item(text: string, x: number, y: number, page: number = 1): RawTextItem {
  return { text, x, right: x + text.length * 6, y, page, height: 9 };
}

function makeLines(itemGrid: RawTextItem[][]): Line[] {
  return itemGrid.map((items, i) => ({
    y: 100 - i * 20,
    items,
    page: items[0]?.page ?? 1,
  }));
}

describe('opening-context boundary feasibility diagnostic', () => {
  // Proposed rule ONLY, never a production header detector. Stop before the
  // first date-bearing line using the existing production date recognition.
  function probe(cells: string[][]) {
    const lines = makeLines(cells.map((row, index) => row.map((text, column) =>
      item(text, column * 220, 100 - index * 20))));
    const firstDatedLine = lines.findIndex((value, index) => index > 0 && isAnchorLine(value));
    return { lines, firstDatedLine, prefix: firstDatedLine < 0 ? null : cells.slice(0, firstDatedLine) };
  }
  const main = ['Date', 'Description', 'Amount'];
  const first = ['15/07/2025', 'MERCHANT A', '100.00'];
  const second = ['16/07/2025', 'MERCHANT B', '200.00'];

  it('retains multiple ordinary heading lines before a dated row', () => {
    const headings = [main, ['', 'Points'], ['', 'Amount in account currency']];
    const result = probe([...headings, first, second]);
    expect(result.prefix).toEqual(headings);
    expect(result.firstDatedLine).toBe(3);
    expect(detectTableRegions(result.lines).tableRegions).toHaveLength(1);
  });

  it('does not mistake a printed date-format label for a transaction date', () => {
    const headings = [main, ['DD/MM/YYYY', 'Points']];
    expect(probe([...headings, first, second]).prefix).toEqual(headings);
  });

  it('cuts off a following heading when an intervening statement-period annotation contains real dates', () => {
    // Constructed counterexample, not a claim about the user's PDF layout.
    const period = ['', 'Period 01/07/2025 - 31/07/2025'];
    const points = ['', 'Points'];
    const result = probe([main, period, points, first, second]);
    expect(detectTableRegions(result.lines).tableRegions).toHaveLength(1);
    expect(isAnchorLine(result.lines[1])).toBe(true);
    expect(result.prefix).toEqual([main]);
    expect(result.prefix).not.toContainEqual(points);
    // Observed counterexample to the candidate rule, not accepted behaviour.
  });

  it('includes an undated entry in the proposed context instead of proving it is a heading', () => {
    const undated = ['', 'ANNUAL CARD FEE', '500.00'];
    const result = probe([main, ['', 'Points'], undated, first, second]);
    expect(result.prefix).toContainEqual(undated);
    expect(result.firstDatedLine).toBe(3);
  });

  it('includes above-date transaction narration in the proposed context', () => {
    const narration = ['', 'MERCHANT A reference'];
    const datedMoney = ['15/07/2025', '', '100.00'];
    const result = probe([main, ['', 'Points'], narration, datedMoney, second]);
    expect(result.prefix).toContainEqual(narration);
    expect(result.firstDatedLine).toBe(3);
  });

  it('stops at the date line of a transaction wrapped over separate date and amount lines', () => {
    const dated = ['15/07/2025'];
    const result = probe([main, ['', 'Points'], dated, ['', 'MERCHANT A', '100.00'], second]);
    expect(result.firstDatedLine).toBe(2);
    expect(result.prefix).toEqual([main, ['', 'Points']]);
  });

  it('cannot establish an end boundary when all entries lack dates', () => {
    const result = probe([main, ['', 'Points'], ['', 'MERCHANT A', '100.00']]);
    expect(result.firstDatedLine).toBe(-1);
    expect(result.prefix).toBeNull();
  });

  it('can repeat an arbitrarily long opening prefix before the first dated line', () => {
    const notices = Array.from({ length: 120 }, (_, index) => ['', `Printed note ${index}`]);
    const result = probe([main, ...notices, first, second]);
    expect(result.prefix).toHaveLength(121);
    // No safety/truncation policy is implied by date recognition itself.
  });
});
