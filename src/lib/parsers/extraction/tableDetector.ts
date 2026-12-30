import type { Line, TableRegion, ProseRegion, ColumnSchema, AssignedLine } from './extractionTypes';
import { MIN_HEADER_CONCEPTS } from './extractionTypes';
import { countDistinctConcepts, matchConcept } from './headerSynonyms';
import { buildColumnSchemas, isAnchorLine } from './schemaBuilder';
import { assignColumns } from './columnAssigner';
import { isDateLike } from '../dateParser';
import { parseMonetaryCell } from '../monetaryCell';
import { debugLog, sensitiveLoggingEnabled } from '@/lib/utils/debug';

// Known limitation: multi-page tables without repeated headers are not detected.
// findRegionEnd stops at page boundaries, so if a table continues on page 2
// without repeating its header row, those continuation rows are classified as
// prose and excluded from the table region.
// See https://github.com/AJ/FinSight/issues/2

const MIN_ANCHOR_LINES = 2;
// 4, not 3: the issuer's international-transactions rows wrap to 5 physical
// lines (verified live 2026-08-18: anchors=13, amountShare=0.92, maxRun=4).
// Prose rejection still holds — scattered prose dates sit 5+ lines apart.
const MAX_RUN_BETWEEN_ANCHORS = 4;
const MIN_ANCHORS_WITH_AMOUNT = 0.5;

const monetary = new Set(['amount', 'debit', 'credit']);

// Keep the original PDF text. Only the evidence check strips direction
// annotations and closes breaks around decimal and grouping separators.
function isAmount(text: string): boolean {
  const value = text.trim().replace(/(?:cr|dr)\.?$/i, '').trim()
    .replace(/(\d)\s*([.,])\s*(?=\d)/g, '$1$2');
  return parseMonetaryCell(value).kind === 'value';
}

// PDF.js can emit "1,234." and "50" as different items. A small
// gap may give the suffix its own unnamed column. Only reconnect the
// punctuation boundary, never two complete numbers or a named neighbour.
function reconnectFragments(row: AssignedLine, schema: ColumnSchema, moved: Set<number>): void {
  const items = row.line.items;
  for (let i = 1; i < items.length; i++) {
    const left = items[i - 1], right = items[i];
    const from = schema.columns[row.assignments[i - 1]];
    const to = schema.columns[row.assignments[i]];
    if (!from || !monetary.has(from.type) || (to !== from && to?.headerText)) continue;
    if (left.y !== right.y || right.x - left.right > Math.min(left.height, right.height) / 2) continue;
    if (!(/\d[.,]$/.test(left.text) && /^\d/.test(right.text)) &&
        !(/\d$/.test(left.text) && /^[.,]\d/.test(right.text)) && right.text !== '%') continue;
    if (to && to !== from) moved.add(to.index);
    row.assignments[i] = from.index;
  }
}

// A repeated balance column can establish tabular structure, but a balance
// alone never qualifies a single posting or becomes its billed amount.
function holdsAmount(row: AssignedLine, schema: ColumnSchema, allowBalance = false): boolean {
  return schema.columns.some(column => {
    if (!monetary.has(column.type) && !(allowBalance && column.type === 'balance')) return false;
    const parts = row.line.items.filter((_, i) => row.assignments[i] === column.index);
    return parts.length > 0 && isAmount(parts.map(item => item.text).join(' '));
  });
}

function acceptsRegion(assigned: AssignedLine[], schema: ColumnSchema, collision: boolean): boolean {
  const anchors: number[] = [];
  for (let i = 1; i < assigned.length; i++) {
    const { line, assignments } = assigned[i];
    if (line.items.some((item, j) => assignments[j] === schema.dateColumnIndex &&
      isDateLike(item.text))) anchors.push(i);
  }
  if (anchors.length === 1) return isSingleRowTable(assigned, schema, assigned[anchors[0]], collision);
  if (anchors.length < MIN_ANCHOR_LINES) return false;
  for (let i = 1; i < anchors.length; i++) {
    if (anchors[i] - anchors[i - 1] - 1 > MAX_RUN_BETWEEN_ANCHORS) return false;
  }
  return anchors.filter(i => holdsAmount(assigned[i], schema, true)).length / anchors.length >= MIN_ANCHORS_WITH_AMOUNT;
}

function isSingleRowTable(
  assigned: AssignedLine[], schema: ColumnSchema, dated: AssignedLine, collision: boolean,
): boolean {
  const headers = assigned[0].line.items.filter(item => item.text.trim()).sort((a, b) => a.x - b.x);
  const concepts = headers.map(header => matchConcept(header.text));
  const anchor = dated.line;
  const tolerance = schema.snapTolerance ?? 0;
  const reject = (reason: string, evidence: Record<string, unknown> = {},
    bandFor?: (item: Line['items'][number]) => string | null): false => {
    if (!sensitiveLoggingEnabled()) return false;
    debugLog({ file: 'lib/parsers/extraction/tableDetector.ts', method: 'reject', sensitive: true }, 'table_detector: single-row rejection', {
      reason, page: anchor.page, tolerance, ...evidence,
      headers: headers.map((header, index) => ({
        text: header.text, x: header.x, right: header.right, y: header.y,
        concept: concepts[index],
        validSpan: Number.isFinite(header.x) && Number.isFinite(header.right) && header.right > header.x,
        overlapsPrevious: index > 0 && headers[index - 1].right > header.x,
      })),
      nearbyLines: assigned.slice(1).flatMap(({ line }, offset) =>
        Math.abs(line.y - anchor.y) <= tolerance * 2.5 ? [{
          rowOffset: offset + 1, y: line.y, isAnchor: line === anchor,
          items: line.items.map(item => ({
            text: item.text, x: item.x, right: item.right, height: item.height,
            bandConcept: bandFor?.(item) ?? null,
            containsDate: isDateLike(item.text),
            containsAmount: isAmount(item.text),
          })),
        }] : []),
    });
    return false;
  };
  if (headers.some((header, i) => !Number.isFinite(header.x) || !Number.isFinite(header.right)
    || header.right <= header.x || (i > 0 && headers[i - 1].right > header.x))) return reject('invalid_or_overlapping_header_geometry');
  if (!concepts.includes('date') || !concepts.includes('description') || !concepts.some(c => c && monetary.has(c))) return reject('missing_transaction_header_concepts');
  if (collision) return reject('ambiguous_column_stacks');
  const itemConcepts = new Map<Line['items'][number], string>();
  for (const row of assigned) {
    row.line.items.forEach((item, index) => {
      const concept = schema.columns[row.assignments[index]]?.type;
      if (concept) itemConcepts.set(item, concept);
    });
  }
  const conceptAt = (item: Line['items'][number]): string | null => itemConcepts.get(item) ?? null;
  const columnEvidence = { columns: schema.columns };
  const hasDate = schema.columns[schema.dateColumnIndex]?.type === 'date';
  const hasAmount = holdsAmount(dated, schema);
  if (!hasDate || !hasAmount) return reject('date_or_amount_outside_expected_column', { hasDate, hasAmount, ...columnEvidence }, conceptAt);
  // Description text can wrap above or below the dated amount line. Do not
  // demand every continuation be on the anchor or treat a numeric total as narrative.
  const hasDescription = assigned.slice(1).some(({ line }) => Math.abs(line.y - anchor.y) <= tolerance * 2.5 &&
    line.items.some(item => conceptAt(item) === 'description' && /\p{L}/u.test(item.text)));
  return hasDescription || reject('no_nearby_description_in_expected_column', { hasDate, hasAmount, ...columnEvidence }, conceptAt);
}

function isHeaderCandidate(line: Line): boolean {
  const texts = line.items.map(i => i.text);
  const { count } = countDistinctConcepts(texts);
  return count >= MIN_HEADER_CONCEPTS;
}

function findRegionEnd(lines: Line[], headerIndex: number): number {
  const headerPage = lines[headerIndex].page;

  for (let i = headerIndex + 1; i < lines.length; i++) {
    if (lines[i].page !== headerPage) return i;
    if (isHeaderCandidate(lines[i])) return i;

    if (i > headerIndex + 1) {
      const prevGap = Math.abs(lines[i - 1].y - lines[i - 2].y);
      const currentGap = Math.abs(lines[i].y - lines[i - 1].y);
      if (currentGap > prevGap * 3 && currentGap > 30) return i;
    }
  }
  return lines.length;
}

export function detectTableRegions(lines: Line[]): {
  tableRegions: TableRegion[];
  proseRegions: ProseRegion[];
  schemas: ColumnSchema[];
  assignedLines: AssignedLine[];
} {
  const tableRegions: TableRegion[] = [];
  const proseRegions: ProseRegion[] = [];
  const schemas: ColumnSchema[] = [];
  const assignedLines: AssignedLine[] = [];
  const tableLineIndices = new Set<number>();

  for (let i = 0; i < lines.length; i++) {
    if (!isHeaderCandidate(lines[i])) continue;

    const endLine = findRegionEnd(lines, i);
    if (i + 1 >= endLine || !lines.slice(i + 1, endLine).some(isAnchorLine)) continue;

    // Use the same physical columns for validation and reconstruction.
    const region = { startLineIndex: i, endLineIndex: endLine, page: lines[i].page };
    let collision = false;
    const [schema] = buildColumnSchemas(lines, [region], () => { collision = true; });
    const assigned = assignColumns(lines, [region], [schema]);
    const moved = new Set<number>();
    for (const row of assigned) if (!row.isHeader) reconnectFragments(row, schema, moved);
    // Only discard an unnamed column created solely by a rejoined fraction.
    // Other rows may still use the same position for actual values.
    for (const index of [...moved].sort((a, b) => b - a)) {
      if (assigned.some(row => row.assignments.includes(index))) continue;
      schema.columns.splice(index, 1);
      schema.columns.forEach((column, i) => { column.index = i; });
      if (schema.dateColumnIndex > index) schema.dateColumnIndex--;
      for (const row of assigned) row.assignments = row.assignments.map(i => i > index ? i - 1 : i);
    }
    if (!acceptsRegion(assigned, schema, collision)) {
      if (sensitiveLoggingEnabled()) {
        debugLog({ file: 'lib/parsers/extraction/tableDetector.ts', method: 'detectTableRegions', sensitive: true },
          'Region rejected', { headerLineIndex: i, endLine, collision });
      }
      continue;
    }

    schema.sourceRegionIndex = tableRegions.length;
    for (const row of assigned) {
      row.regionIndex = schema.sourceRegionIndex;
      assignedLines.push(row);
    }
    schemas.push(schema);
    tableRegions.push(region);
    for (let j = i; j < endLine; j++) tableLineIndices.add(j);
  }

  // Prose, just like tables, must never inherit a preceding page's coordinates.
  for (let i = 0; i < lines.length;) {
    if (tableLineIndices.has(i)) {
      i++;
      continue;
    }
    const startLineIndex = i;
    const page = lines[i].page;
    do { i++; } while (i < lines.length && lines[i].page === page && !tableLineIndices.has(i));
    proseRegions.push({ startLineIndex, endLineIndex: i, page });
  }
  return { tableRegions, proseRegions, schemas, assignedLines };
}
