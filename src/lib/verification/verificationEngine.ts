import { contradictsBothDateReadings, extractAllDatesFromText, identifyStatementDateOrder, isDateInterpretationUncertain, type StatementDateOrderEvidence } from '@/lib/parsers/dateParser';
import { Transaction } from '@/models/Transaction';
import { SourceType } from '@/models/SourceType';
import { debugLog } from '@/lib/utils/debug';
import { totalsAgree } from './verificationStatus';
import { currencyScale, minorUnits } from '@/lib/currencyPrecision';
import { exactAmount, parseStructuredRows, parseCellAmount, determineTypeFromColumns } from './structuredRowParser';
import type { StructuredRow } from './structuredRowParser';
import { normalizeSourceDescription, transactionDuplicateFieldsKey } from '@/lib/review/reviewReasons';

//
// TYPES
//

export type StatementMeta =
  | { kind: 'bank'; openingBalance?: number; closingBalance?: number; currency?: string }
  | {
      kind: 'credit_card';
      previousBalance?: number;
      totalDue?: number;
      paymentsReceived?: number;
      purchasesAndCharges?: number;
      interestCharged?: number;
      lateFee?: number;
      otherCharges?: number;
      // NOTE: cashbackEarned ("earned this cycle") is NOT the same as cashback credited
      // (the amount actually applied to the card this cycle). Earned is often accrued and
      // credited in a later cycle. Only the CREDITED figure is relevant to this app's
      // reconciliation — the realized credit is the rewards transaction, not this summary field.
      cashbackEarned?: number;
      currency?: string;
    };

export interface VerifiedTransaction extends Transaction {
  confidence: number
  evidenceAnchor?: number
  verification: {
    amountUnconfirmed?: boolean
    descriptionUnconfirmed?: boolean
    amountMatched: boolean
    dateMatched: boolean
    dateCheck?: 'inconclusive' | 'unconfirmed' | 'not_rechecked' | 'mismatch'
    descriptionMatched: boolean
    contextMatched: boolean
    typeMatched: boolean
    typeContradicted?: boolean
    /** A recognized source cell disagrees; whole-row fallback cannot override it. */
    sourceFieldsContradicted?: boolean
    /** The cited line corroborated the transaction. */
    lineMatched?: boolean
  }
}

export interface VerificationReport {
  verified: VerifiedTransaction[]
  // Rows with a source check still unresolved or with conflicting evidence.
  rejected: VerifiedTransaction[]
  duplicates: Transaction[]
  reconciliation: {
    passed: boolean
    computed?: number
    fromStatement?: number
    difference?: number
    currency?: string
    unavailableReason?: 'missing' | 'currency' | 'precision'
  }
  ccAggregate?: {
    statementTotals: {
      passed: boolean
      computedTotalDue?: number
      statementTotalDue?: number
    }
    transactionSums: {
      passed: boolean
      totalDebits: number
      totalCredits: number
      totalFees: number
      totalPayments?: number
      statementPurchases?: number
      statementPayments?: number
      currency?: string
      statementFees?: number
      /** Full debit total, after resolving whether summary charges overlap. */
      statementDebits?: number
      comparisonIssue?: string
    }
  }
  overallConfidence: number
}

//
// CONFIGURATION
//

const MAX_CONTRADICTION_SCORE = 74    // Compatibility with older diagnostic scores


interface SourceLineRange { start: number; end: number }

//
// PUBLIC ENTRY
//

type DateMatchingOrder = "DMY" | "MDY" | StatementDateOrderEvidence;

export function verifyStatement(
  rawText: string,
  transactions: Transaction[],
  meta: StatementMeta,
  dateOrderEvidence?: StatementDateOrderEvidence,
): VerificationReport {

  // Keep punctuation in source amounts. Removing it first could turn malformed
  // "12@34" into evidence for 1234 before the shared monetary parser sees it.
  const normalizedText = rawText.toLowerCase().replace(/[ \t]+/g, ' ')
  // Use the full statement evidence supplied to extraction, including conflicts.
  const order = dateOrderEvidence ?? identifyStatementDateOrder(rawText);
  // PDF source matching requires evidence. Keep the tabular importer's
  // day-first default when its file contains no decisive example.
  const preferredOrder = dateOrderEvidence ?? (order.kind === 'unknown' ? 'DMY' : order);
  const structured = parseStructuredRows(rawText)

  debugLog({ file: 'lib/verification/verificationEngine.ts', method: 'verifyStatement', sensitive: true }, 'verification', `parseStructuredRows result: ${structured ? `rows=${structured.rows.length} headers=${structured.headers.join(',')} delimiter=${structured.delimiter}` : 'null'}`);
  if (!structured) {
    const lines = rawText.split('\n').filter(l => l.trim());
    const hasPipes = lines.filter(l => l.includes('||')).length;
    debugLog({ file: 'lib/verification/verificationEngine.ts', method: 'verifyStatement' }, 'verification', `parseStructuredRows null reason: totalLines=${lines.length} linesWith||=${hasPipes}`);
    debugLog({ file: 'lib/verification/verificationEngine.ts', method: 'verifyStatement', sensitive: true }, 'verification: first lines when structured parsing failed', lines.slice(0, 3));
  }

  const verified: VerifiedTransaction[] = []
  const rejected: VerifiedTransaction[] = []
  const duplicates: Transaction[] = []

  const signatureSet = new Set<string>()
  const usedRowIndices = structured ? new Set<number>() : null;
  const usedPositions = new Set<number>();
  const ranges: SourceLineRange[] = [];
  let offset = 0;
  for (const line of normalizedText.split('\n')) {
    ranges.push({ start: offset, end: offset + line.length });
    offset += line.length + 1;
  }
  const structuredByLine = new Map(structured?.rows.map(row => [row.sourceLine, row]));

  for (const tx of transactions) {
    let result: VerifiedTransaction;

    if (tx.sourceLine !== undefined) {
      const range = ranges[tx.sourceLine - 1];
      const row = structuredByLine.get(tx.sourceLine);
      if (!range || (row && usedRowIndices?.has(row.rowIndex))) {
        result = noSourceMatch(tx);
      } else if (row && usedRowIndices) {
        result = verifyTransactionStructured(tx, [row], usedRowIndices, preferredOrder, range);
      } else {
        result = verifyTransactionProgressive(tx, normalizedText, usedPositions, preferredOrder, range);
      }
      if (result.verification.amountMatched && result.verification.descriptionMatched &&
          !result.verification.sourceFieldsContradicted) {
        result.verification.lineMatched = true;
      }
    } else if (structured && usedRowIndices) {
      result = verifyTransactionStructured(tx, structured.rows, usedRowIndices, preferredOrder);
    } else {
      result = verifyTransactionProgressive(tx, normalizedText, usedPositions, preferredOrder);
    }

    const dateUncertain = dateOrderEvidence || tx.sourceDateText
      ? isDateInterpretationUncertain(tx.sourceDateText, order)
      : [...tx.reviewReasons, ...tx.dismissedReviewReasons].includes('date_interpretation_uncertain');
    const mismatch = contradictsBothDateReadings(tx.sourceDateText, tx.date);
    if (mismatch || dateUncertain) {
      result = makeVerifiedTransaction(tx, Math.max(0, result.confidence - (result.verification.dateMatched ? 23 : 0)), result.evidenceAnchor,
        { ...result.verification, dateMatched: false, dateCheck: mismatch ? 'mismatch' : 'inconclusive' });
    } else if (!result.verification.dateMatched &&
        (result.verification.contextMatched || !result.verification.descriptionUnconfirmed)) {
      result.verification.dateCheck = 'unconfirmed';
    }
    const { amountMatched, dateMatched, descriptionMatched, sourceFieldsContradicted } = result.verification;
    const sourceMatched = amountMatched && dateMatched && descriptionMatched && !sourceFieldsContradicted;

    debugLog({ file: 'lib/verification/verificationEngine.ts', method: 'verifyStatement', sensitive: true }, 'verification: transaction result', {
      description: tx.description?.substring(0, 40),
      amount: tx.amount,
      type: tx.type,
      amountMatched: result.verification.amountMatched,
      dateMatched: result.verification.dateMatched,
      dateCheck: result.verification.dateCheck,
      descriptionMatched: result.verification.descriptionMatched,
      typeMatched: result.verification.typeMatched,
      contextMatched: result.verification.contextMatched,
      confidence: result.confidence,
      verdict: result.verification.sourceFieldsContradicted ? 'POSSIBLE_MISMATCH'
        : sourceMatched ? 'SOURCE_MATCHED' : 'INCONCLUSIVE',
    });

    // Similar purchases remain independently verifiable, regardless of row position.
    const signature = transactionDuplicateFieldsKey(tx);
    if (signatureSet.has(signature)) duplicates.push(tx);
    signatureSet.add(signature);

    if (sourceMatched) {
      verified.push(result)
    } else {
      rejected.push(result)
    }
  }

  const totals = postingTotals(transactions, meta);
  const reconciliation = reconcile(totals, meta)

  const ccAggregate = meta.kind === 'credit_card'
    ? buildCCAggregate(transactions, meta, reconciliation, totals)
    : undefined

  const overallConfidence = ccAggregate
    ? computeCCOverallConfidence(verified, reconciliation, ccAggregate)
    : computeOverallConfidence(verified, reconciliation)

  return {
    verified,
    rejected,
    duplicates,
    reconciliation,
    ...(ccAggregate ? { ccAggregate } : {}),
    overallConfidence
  }
}

//
// PROGRESSIVE RAW TEXT MATCHING
//

/** Local O(n) totals refresh. Source-text evidence is deliberately not reverified. */
export function recheckStatementTotals(
  transactions: Transaction[],
  meta: StatementMeta,
  original: VerificationReport,
): VerificationReport {
  const ids = new Set(transactions.map(t => t.id));
  const currentRows = new Map(transactions.map(row => [row.id, row]));
  const refreshDate = (old: VerifiedTransaction) => {
    const current = currentRows.get(old.id);
    if (!current || current.date.getTime() === old.date.getTime()) return old;
    return makeVerifiedTransaction(current, Math.max(0, old.confidence - (old.verification.dateMatched ? 23 : 0)), old.evidenceAnchor,
      { ...old.verification, dateMatched: false, dateCheck: 'not_rechecked' });
  };
  const verified = original.verified.filter(t => ids.has(t.id)).map(refreshDate);
  const rejected = original.rejected.filter(t => ids.has(t.id)).map(refreshDate);
  const duplicates = original.duplicates.filter(t => ids.has(t.id));
  const totals = postingTotals(transactions, meta);
  const reconciliation = reconcile(totals, meta);
  const ccAggregate = meta.kind === 'credit_card'
    ? buildCCAggregate(transactions, meta, reconciliation, totals) : undefined;
  return {
    verified, rejected, duplicates, reconciliation,
    ...(ccAggregate ? { ccAggregate } : {}),
    overallConfidence: ccAggregate
      ? computeCCOverallConfidence(verified, reconciliation, ccAggregate)
      : computeOverallConfidence(verified, reconciliation),
  };
}

interface AmountCandidate {
  position: number;
  context: string;
  amountOffset: number;
  cashMarker?: 'credit' | 'debit' | 'ambiguous';
}

function verifyTransactionProgressive(
  tx: Transaction,
  rawText: string,
  usedPositions: Set<number>,
  preferredOrder: DateMatchingOrder = "DMY",
  range?: SourceLineRange,
): VerifiedTransaction {
  // Prefer the complete printed decimal before a shorter variant at the same offset.
  const amountVariants = generateAmountVariants(tx.amount).sort((a, b) => b.length - a.length);
  const candidates: AmountCandidate[] = [];
  const candidatePositions = new Set<number>();
  const searchText = range ? rawText.slice(range.start, range.end) : rawText;
  const sourceOffset = range?.start ?? 0;

  for (const variant of amountVariants) {
    let searchStart = 0;
    while (searchStart < searchText.length) {
      const match = searchText.indexOf(variant, searchStart);
      if (match === -1) break;
      searchStart = match + variant.length;
      const idx = sourceOffset + match;
      if (usedPositions.has(idx) || candidatePositions.has(idx)) continue;
      // Reject substring matches inside larger numbers: "500" must not match inside "49500"
      const before = idx > 0 ? rawText[idx - 1] : ' ';
      const afterIdx = idx + variant.length;
      const after = afterIdx < rawText.length ? rawText[afterIdx] : ' ';
      if (/\d/.test(before) || /\d/.test(after)) continue;
      if (!matchesCompleteAmountToken(rawText, idx, variant.length, tx.amount, tx.localCurrency.code)) continue;
      const lineStart = rawText.lastIndexOf('\n', idx);
      const lineEnd = rawText.indexOf('\n', idx);
      const contextStart = lineStart + 1;
      const contextEnd = lineEnd === -1 ? rawText.length : lineEnd;
      const context = rawText.slice(contextStart, contextEnd);
      const suffix = /^(?:\s*)(cr|credit|dr|debit)\b/i.exec(rawText.slice(idx + variant.length, contextEnd));
      candidatePositions.add(idx);
      candidates.push({
        position: idx,
        context,
        amountOffset: idx - contextStart,
        cashMarker: suffix ? (/^(cr|credit)$/i.test(suffix[1]) ? 'credit' : 'debit') : undefined,
      });
    }
  }

  if (candidates.length === 0) {
    return noSourceMatch(tx);
  }
  if (range && scoreDescriptionMatch(candidates[0].context, tx) < 0.6) {
    const result = noSourceMatch(tx);
    result.verification.descriptionUnconfirmed = true;
    return result;
  }

  // A suffix attached to a complete amount outranks a sign/keyword elsewhere
  // on that same line, not an unmarked amount on a different transaction line.
  const markedContexts = new Map<string, NonNullable<AmountCandidate['cashMarker']>>();
  for (const candidate of candidates) {
    if (!candidate.cashMarker) continue;
    const existing = markedContexts.get(candidate.context);
    markedContexts.set(candidate.context, existing && existing !== candidate.cashMarker
      ? 'ambiguous' : candidate.cashMarker);
  }
  let filtered = candidates.filter(c => c.cashMarker || !markedContexts.has(c.context));
  for (const candidate of filtered) {
    if (markedContexts.get(candidate.context) === 'ambiguous') candidate.cashMarker = 'ambiguous';
  }

  // Date filter — match by parsing (order-aware), fixing the HDFC comma form here too
  // (the previous raw substring.includes() missed "03 nov, 2025").
  const isValidDate = tx.date instanceof Date && !isNaN(tx.date.getTime());
  if (isValidDate) {
    const dateFiltered = filtered.filter(c => dateMatchesInText(c.context, tx, preferredOrder));
    if (dateFiltered.length > 0) filtered = dateFiltered;
  }

  if (filtered.length === 1) {
    return scoreCandidate(tx, filtered[0], usedPositions, preferredOrder);
  }

  // Score remaining by description
  let bestScore = -1;
  for (const candidate of filtered) {
    const score = scoreDescriptionMatch(candidate.context, tx);
    bestScore = Math.max(bestScore, score);
  }
  filtered = filtered.filter(c => scoreDescriptionMatch(c.context, tx) === bestScore);

  // Establish row identity before direction: a different merchant/date with
  // the same amount must not rescue an explicitly contradicted source row.
  const typeFiltered = filtered.filter(c => checkTypeEvidence(c, tx).kind !== 'contradicted');
  if (typeFiltered.length > 0) filtered = typeFiltered;

  return scoreCandidate(tx, filtered[0], usedPositions, preferredOrder);
}

type TypeEvidence =
  | { kind: 'structural' }   // CR/DR suffix or +/- sign — strongest signal
  | { kind: 'keyword' }      // Keyword match — weaker signal
  | { kind: 'cc_payment' }   // CC payment context bypass
  | { kind: 'none' }         // No evidence either way
  | { kind: 'contradicted' }; // Evidence opposes the transaction type

function checkTypeEvidence(candidate: AmountCandidate, tx: Transaction): TypeEvidence {
  const { context, amountOffset, cashMarker } = candidate;
  // Equal amounts with opposing markers on one raw line are ambiguous;
  // descriptive words cannot decide which cash cell belongs to the row.
  if (cashMarker === 'ambiguous') return { kind: 'none' };
  if (cashMarker) {
    return { kind: cashMarker === tx.type ? 'structural' : 'contradicted' };
  }
  const hasCreditKeyword = /\b(credit|cr|deposit|in|received|refund)\b/.test(context);
  const hasDebitKeyword = /\b(debit|dr|withdrawal|out|paid|sent|payment\s+to)\b/.test(context);
  const hasCCPaymentContext =
    tx.sourceType === SourceType.CreditCard &&
    /\b(payment|paid|billpay|autopay|neft|imps|upi|rtgs)\b/.test(context) &&
    /\b(cc|card|credit\s+card|bill|payment)\b/.test(context);

  // Preserve existing sign conventions, but only for this complete amount.
  const beforeAmount = context.slice(0, amountOffset);
  const hasMinusSign = /[-(]$/.test(beforeAmount);
  const hasPlusSign = /\+$/.test(beforeAmount);

  if (tx.type === 'credit') {
    if (hasCCPaymentContext) return { kind: 'cc_payment' };
    if (hasPlusSign) return { kind: 'structural' };
    if (hasCreditKeyword && !hasDebitKeyword) return { kind: 'keyword' };
  } else {
    if (hasMinusSign) return { kind: 'structural' };
    if (hasDebitKeyword && !hasCreditKeyword) return { kind: 'keyword' };
  }
  // Ambient opposite-direction words alone are inconclusive, not contradictions.
  return { kind: 'none' };
}

function scoreDescriptionMatch(context: string, tx: Transaction): number {
  const normalizedDesc = normalizeSourceDescription(tx.description);
  const source = normalizeSourceDescription(context);
  if (!normalizedDesc) return 0;
  if (source === normalizedDesc || (' ' + source + ' ').includes(' ' + normalizedDesc + ' ')) return 1;
  const words = normalizedDesc.split(' ').filter(word => word.length >= 3);
  return words.length ? words.filter(word => source.includes(word)).length / words.length : 0;
}

function scoreCandidate(
  tx: Transaction,
  candidate: AmountCandidate,
  usedPositions: Set<number>,
  preferredOrder: DateMatchingOrder = "DMY",
): VerifiedTransaction {
  usedPositions.add(candidate.position);

  const amountMatched = true;
  const typeResult = checkTypeEvidence(candidate, tx);
  const typeMatched = typeResult.kind !== 'none' && typeResult.kind !== 'contradicted';

  const dateMatched = dateMatchesInText(candidate.context, tx, preferredOrder);

  const descriptionMatched = scoreDescriptionMatch(candidate.context, tx) >= 0.6;

  let confidence = 0;
  if (amountMatched) confidence += 34;
  // A missing marker contributes no points. Keywords remain a weaker diagnostic signal.
  if (typeResult.kind === 'structural') {
    confidence += 28;
  } else if (typeResult.kind === 'keyword' || typeResult.kind === 'cc_payment') {
    confidence += 14;
  }
  if (dateMatched) confidence += 23;
  if (descriptionMatched) confidence += 15;

  const sourceFieldsContradicted = typeResult.kind === 'contradicted';
  return makeVerifiedTransaction(tx, sourceFieldsContradicted
    ? Math.min(confidence, MAX_CONTRADICTION_SCORE) : confidence, candidate.position, {
    amountMatched,
    dateMatched,
    descriptionMatched,
    contextMatched: true,
    typeMatched,
    ...(sourceFieldsContradicted ? { sourceFieldsContradicted: true, typeContradicted: true } : {}),
  });
}

//
// AMOUNT TOKEN CHECK
//

/** A textual search hit is evidence only if its complete monetary token parses. */
function matchesCompleteAmountToken(text: string, start: number, length: number, amount: number, code: string): boolean {
  let left = start;
  let right = start + length;
  const boundary = /[\s|:;\[\]]/;
  while (left > 0 && !boundary.test(text[left - 1])) left--;
  while (right < text.length && !boundary.test(text[right])) right++;
  // Progressive verification already recognizes these direction suffixes;
  // strip only those decorations here, without changing the shared grammar.
  const parsed = parseCellAmount(text.slice(left, right).replace(/(?:credit|debit|dr)$/i, ''));
  return exactAmount(parsed, amount, code);
}

function noSourceMatch(tx: Transaction): VerifiedTransaction {
  return makeVerifiedTransaction(tx, 0, undefined, {
    amountMatched: false, dateMatched: false, descriptionMatched: false,
    contextMatched: false, typeMatched: false,
  });
}

//
// STRUCTURED ROW MATCHING
//

function verifyTransactionStructured(
  tx: Transaction,
  rows: StructuredRow[],
  usedRowIndices: Set<number>,
  preferredOrder: DateMatchingOrder = "DMY",
  range?: SourceLineRange,
): VerifiedTransaction {
  // A citation identifies the row independently of the extracted amount.
  // Searching the whole line here would also accept a running balance or reference.
  const row = range ? rows[0] : findBestMatchingRow(rows, tx, usedRowIndices, preferredOrder)?.row;
  if (!row) return noSourceMatch(tx);

  const amountMatched = rowHasAmount(row, tx);
  const descriptionMatched = matchDescriptionField(row, tx);
  const dateMatched = matchDateField(row, tx, preferredOrder);
  const direction = determineTypeFromColumns(row.cells, tx.amount, tx.localCurrency.code);
  const typeMatched = amountMatched && direction === tx.type;
  const typeContradicted = amountMatched && direction !== null && direction !== tx.type;
  const contradicted = !amountMatched || !descriptionMatched || typeContradicted;
  const confidence = (amountMatched ? 34 : 0) + (typeMatched ? 28 : 0) +
    (dateMatched ? 23 : 0) + (descriptionMatched ? 15 : 0);
  usedRowIndices.add(row.rowIndex);
  return makeVerifiedTransaction(tx, contradicted ? Math.min(confidence, MAX_CONTRADICTION_SCORE) : confidence,
    row.rowIndex, {
      amountMatched, dateMatched, descriptionMatched, contextMatched: true, typeMatched,
      ...(!amountMatched && { amountUnconfirmed: true }),
      ...(!descriptionMatched && { descriptionUnconfirmed: true }),
      ...(contradicted && { sourceFieldsContradicted: true }),
      ...(typeContradicted && { typeContradicted: true }),
    });
}

function findBestMatchingRow(
  rows: StructuredRow[],
  tx: Transaction,
  usedRowIndices: Set<number>,
  preferredOrder: DateMatchingOrder = "DMY",
): { row: StructuredRow; score: number } | null {
  const candidates = rows.filter(row => !usedRowIndices.has(row.rowIndex));

  let best: { row: StructuredRow; score: number } | null = null;

  for (const row of candidates) {
    const date = matchDateField(row, tx, preferredOrder);
    const description = matchDescriptionField(row, tx);
    const amount = rowHasAmount(row, tx);
    if (!amount && !(date && description)) continue;
    const score = (amount ? 4 : 0) + (date ? 2 : 0) + (description ? 1 : 0);

    if (!best || score > best.score) {
      best = { row, score };
    }
  }

  return best;
}

function rowHasAmount(row: StructuredRow, tx: Transaction): boolean {
  const { amount, debit, credit } = row.cells;
  // Duplicate or misaligned monetary headings cannot identify a unique source.
  const headings = row.positionalCells.filter(cell => cell.header && /^(?:billed amount|amount billed|amount(?:s| \([a-z]{3}\))?|amt)$/i.test(cell.header.trim()));
  if (headings.length > 1) return false;
  const code = headings[0]?.header?.match(/\(([a-z]{3})\)/i)?.[1];
  if (code && code.toUpperCase() !== tx.localCurrency.code) return false;
  // Blank and zero placeholders in the opposite column are common.
  const values = [amount, debit, credit].filter(cell => cell && !/^(?:-|--)$/.test(cell))
    .map(parseCellAmount).filter(value => value !== 0);
  return values.length === 1 && exactAmount(values[0], tx.amount, tx.localCurrency.code);
}

function matchDateField(row: StructuredRow, tx: Transaction, preferredOrder: DateMatchingOrder = "DMY"): boolean {
  const dateCell = row.cells['date'] ?? '';
  if (!dateCell) return false;
  return dateMatchesInText(dateCell, tx, preferredOrder);
}

function matchDescriptionField(row: StructuredRow, tx: Transaction): boolean {
  const descCell = row.cells['description'] ?? '';
  if (!descCell) return false;

  return scoreDescriptionMatch(descCell, tx) >= 0.6;
}

function makeVerifiedTransaction(
  tx: Transaction,
  confidence: number,
  evidenceAnchor: number | undefined,
  verification: VerifiedTransaction['verification'],
): VerifiedTransaction {
  return Object.assign(Object.create(Transaction.prototype), {
    ...tx,
    confidence,
    evidenceAnchor,
    verification,
  }) as VerifiedTransaction;
}

//
// RECONCILIATION
//

function postingTotals(rows: Transaction[], meta: StatementMeta) {
  const currency = meta.currency ?? rows[0]?.localCurrency.code ?? 'INR';
  const scale = currencyScale(currency);
  let debits = 0, credits = 0;
  let issue: 'currency' | 'precision' | undefined;
  for (const row of rows) {
    const units = minorUnits(row.amount, scale);
    if (row.localCurrency.code !== currency) issue = 'currency';
    else if (!Number.isFinite(row.amount) || units / scale !== row.amount) issue ??= 'precision';
    if (row.type === 'debit') debits += units;
    else credits += units;
  }
  return { currency, scale, debits, credits, issue };
}

function reconcile(
  totals: ReturnType<typeof postingTotals>, meta: StatementMeta,
): VerificationReport['reconciliation'] {
  const { scale, credits, debits } = totals;
  const opening = meta.kind === 'bank' ? meta.openingBalance : meta.previousBalance;
  const closing = meta.kind === 'bank' ? meta.closingBalance : meta.totalDue;
  const { currency, issue } = totals;
  if (issue) return { passed: false, currency, unavailableReason: issue };
  if (opening == null || closing == null) return { passed: false, currency, unavailableReason: 'missing' };
  if (![opening, closing].every(value => Number.isFinite(value) && minorUnits(value, scale) / scale === value)) {
    return { passed: false, currency, unavailableReason: 'precision' };
  }
  const computed = minorUnits(opening, scale) + (meta.kind === 'bank' ? credits - debits : debits - credits);
  const difference = Math.abs(computed - minorUnits(closing, scale));
  debugLog({ file: 'lib/verification/verificationEngine.ts', method: 'reconcile', sensitive: true },
    'verification: statement reconciliation', { opening, closing, debits: debits / scale, credits: credits / scale });
  return { passed: difference === 0, currency, computed: computed / scale,
    fromStatement: closing, difference: difference / scale };
}

// CC AGGREGATE VERIFICATION
//

// Resolve summary scope using ONLY the summary equation, never whichever
// candidate happens to match the transaction extraction being verified.
function statementDebitTotal(meta: Extract<StatementMeta, { kind: 'credit_card' }>, scale: number): {
  amount?: number; issue?: string;
} {
  if (meta.purchasesAndCharges == null) return {};
  const units = (value: number) => minorUnits(value, scale);
  const purchases = units(meta.purchasesAndCharges);
  const charges = units(meta.interestCharged ?? 0) + units(meta.lateFee ?? 0) + units(meta.otherCharges ?? 0);
  if (charges === 0) return { amount: meta.purchasesAndCharges };
  if (meta.previousBalance != null && meta.paymentsReceived != null && meta.totalDue != null) {
    const delta = units(meta.previousBalance) + purchases - units(meta.paymentsReceived) - units(meta.totalDue);
    const included = delta === 0;
    const additional = delta + charges === 0;
    if (included !== additional) return { amount: (included ? purchases : purchases + charges) / scale };
  }
  return { issue: 'Cannot determine whether the summary charges are included in Purchases & Charges. The debit-total comparison is unconfirmed.' };
}

function buildCCAggregate(
  transactions: Transaction[],
  meta: Extract<StatementMeta, { kind: 'credit_card' }>,
  reconciliation: VerificationReport['reconciliation'],
  totals: ReturnType<typeof postingTotals>,
): NonNullable<VerificationReport['ccAggregate']> {
  const { scale, currency } = totals;
  const totalDebits = totals.debits / scale;
  const totalCredits = totals.credits / scale;

  // Debit breakdown
  const totalPurchases = sumBySubType(transactions, 'debit', ['purchase']);
  const totalFees = sumBySubType(transactions, 'debit', ['bank_charge', 'charge', 'interest']);

  // Credit breakdown
  const totalPayments = sumBySubType(transactions, 'credit', ['debt']);

  // Statement-side sums (full debit/credit stacks)
  const comparable = !totals.issue && [meta.purchasesAndCharges, meta.interestCharged, meta.lateFee,
    meta.otherCharges, meta.paymentsReceived, meta.previousBalance, meta.totalDue]
    .every(value => value == null || minorUnits(value, scale) / scale === value);
  const debitSummary = comparable ? statementDebitTotal(meta, scale)
    : { issue: totals.issue === 'currency'
      ? 'Transaction totals cannot combine different billed currencies.'
      : 'Transaction or summary amounts exceed the precision of the billed currency.' };
  const statementDebits = debitSummary.amount;
  // paymentsReceived is the summary's combined Payments/Credits figure.
  // Cashback and refunds already belong to that total; never add them again.
  const statementCredits = comparable ? meta.paymentsReceived : undefined;
  const comparisonIssue = debitSummary.issue ??
    (statementDebits === undefined || statementCredits == null
      ? 'The statement summary does not provide both debit and credit totals. Transaction totals cannot be fully confirmed.'
      : undefined);

  // Like-for-like comparisons
  // Primary: full debit/credit totals against full statement sums
  const debitTotalsMatch = statementDebits !== undefined
    ? totalsAgree(totalDebits, statementDebits, currency)
    : !debitSummary.issue;
  const creditTotalsMatch = statementCredits != null
    ? totalsAgree(totalCredits, statementCredits, currency)
    : true;

  const ccAggregate = {
    statementTotals: {
      passed: reconciliation.passed,
      computedTotalDue: reconciliation.computed,
      statementTotalDue: reconciliation.fromStatement,
    },
    transactionSums: {
      passed: !comparisonIssue && debitTotalsMatch && creditTotalsMatch,
      totalDebits,
      totalCredits,
      totalFees,
      // Subtype breakdown is diagnostic only, not a comparison to combined summary totals.
      totalPayments,
      statementPurchases: meta.purchasesAndCharges,
      statementPayments: statementCredits,
      currency,
      statementDebits,
      comparisonIssue,
    },
  };

  debugLog({ file: 'lib/verification/verificationEngine.ts', method: 'buildCCAggregate' }, '[CC Verification] final verdict', {
    statementTotalsPassed: ccAggregate.statementTotals.passed,
    transactionSumsPassed: ccAggregate.transactionSums.passed,
    debitTotalsMatch,
    creditTotalsMatch,
  });
  debugLog({ file: 'lib/verification/verificationEngine.ts', method: 'buildCCAggregate', sensitive: true },
    'credit card reconciliation amounts', { totalPurchases, totalFees, totalPayments, statementDebits, statementCredits });

  return ccAggregate;
}

function sumBySubType(
  transactions: Transaction[],
  type: 'debit' | 'credit',
  subTypes: string[],
): number {
  return transactions
    .filter(t => t.type === type && t.transactionSubType !== undefined && subTypes.includes(t.transactionSubType))
    .reduce((s, t) => s + t.amount, 0);
}

function computeCCOverallConfidence(
  verified: VerifiedTransaction[],
  reconciliation: VerificationReport['reconciliation'],
  ccAggregate: NonNullable<VerificationReport['ccAggregate']>,
): number {
  // Use plain average without reconciliation bonus — reconciliation is already weighted in
  // via statementTotalsConfidence (25%), so including the bonus here would double-count it.
  const transactionConfidence = verified.length === 0
    ? 0
    : verified.reduce((s, t) => s + t.confidence, 0) / verified.length;
  const statementTotalsConfidence = reconciliation.passed
    ? 100
    : reconciliation.difference !== undefined && reconciliation.difference < 100
      ? 50
      : 0;

  const sums = ccAggregate.transactionSums;
  let transactionSumsConfidence = 0;
  if (sums.passed) {
    transactionSumsConfidence = 100;
  } else {
    if (sums.statementDebits !== undefined && totalsAgree(sums.totalDebits, sums.statementDebits, sums.currency)) transactionSumsConfidence += 50;
    if (sums.statementPayments !== undefined && totalsAgree(sums.totalCredits, sums.statementPayments, sums.currency)) transactionSumsConfidence += 50;
  }

  return Math.round(
    transactionConfidence * 0.5 +
    statementTotalsConfidence * 0.25 +
    transactionSumsConfidence * 0.25,
  );
}

//
// HELPERS
//

function generateAmountVariants(amount: number): string[] {
  return [
    String(amount),
    amount.toFixed(2),
    amount.toLocaleString("en-IN"),
    amount.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
    amount.toLocaleString("en-US"),
    amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
    amount.toFixed(0),
  ]
}

// Whether tx.date appears in `haystack`, by PARSING every date token in the text and comparing
// by calendar day. Replaces the generate-and-substring variant matcher, which had drifted from
// the parser and missed HDFC's "03 nov, 2025" comma form. `preferredOrder` disambiguates numeric
// dd/MM vs MM/dd dates (detected once per statement in verifyStatement). Extracts ALL date tokens
// so a transaction whose date is the second token (e.g. a posting date after a value date) still
// matches — preserving the original "appears anywhere" semantics.
export function dateMatchesInText(
  haystack: string,
  tx: Transaction,
  preferredOrder: DateMatchingOrder = "DMY",
): boolean {
  const isValidDate = tx.date instanceof Date && !isNaN(tx.date.getTime());
  if (!isValidDate) return false;

  const found = extractAllDatesFromText(haystack, preferredOrder);
  return found.some(
    (d) =>
      d.getFullYear() === tx.date.getFullYear() &&
      d.getMonth() === tx.date.getMonth() &&
      d.getDate() === tx.date.getDate(),
  );
}

function computeOverallConfidence(
  verified: VerifiedTransaction[],
  reconciliation: { passed: boolean }
): number {
  if (verified.length === 0) return 0

  const avg =
    verified.reduce((s, t) => s + t.confidence, 0) /
    verified.length

  const reconciliationBonus = reconciliation.passed ? 15 : 0

  return Math.min(100, Math.round(avg + reconciliationBonus))
}
