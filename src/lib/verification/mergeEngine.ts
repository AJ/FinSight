/**
 * Merge engine - combines multi-pass outputs into canonical dataset.
 */

import { extractionScale } from '@/lib/parsers/balanceReconcile';
import { statementDebitTotal } from './statementDebitTotal';
import { minorUnits } from '@/lib/currencyPrecision';
import type { ExtractedTransaction } from '@/types/extractedTransaction';
import type { StatementExtractionData } from '@/lib/parsers/extractionResult';
import type { CCSummary, BankSummary } from '@/lib/parsers/extractSummary';
import type { TransactionsOutput } from '@/lib/parsers/extractTransactions';
import type { RewardsOutput } from '@/lib/parsers/extractRewards';
import { debugLog, sensitiveLoggingEnabled } from '@/lib/utils/debug';
import { checkExtractedTransactionFields } from '@/lib/validation/extractedTransactionFields';
import { validateCCSummary, validateRewardsOutput } from './validationEngine';
import { rewardCollectionSignature } from '@/lib/creditCard/rewardDetails';
import type { ReportedPointsChange, ReportedPointsExpiry } from '@/types/rewards';

function compareTwoStrings(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;

  const bigramsA = new Set<string>();
  const bigramsB = new Set<string>();

  for (let i = 0; i < a.length - 1; i++) {
    bigramsA.add(a.substring(i, i + 2));
  }
  for (let i = 0; i < b.length - 1; i++) {
    bigramsB.add(b.substring(i, i + 2));
  }

  const intersection = new Set([...bigramsA].filter(x => bigramsB.has(x)));
  return (2 * intersection.size) / (bigramsA.size + bigramsB.size);
}

function deduplicateTransactions(transactions: ExtractedTransaction[]): {
  deduped: ExtractedTransaction[];
  duplicatesRemoved: number;
  potentialDuplicates: Array<{ tx: ExtractedTransaction; matchedWith: ExtractedTransaction }>;
} {
  const result: ExtractedTransaction[] = [];
  const potentialDuplicates: Array<{ tx: ExtractedTransaction; matchedWith: ExtractedTransaction }> = [];

  for (const tx of transactions) {
    const match = result.find(existing => isNearDuplicate(existing, tx));

    if (match) {
      potentialDuplicates.push({ tx, matchedWith: match });
    }
    // Always keep the transaction — what looks like a duplicate may be legitimate
    // (e.g., debit+credit to same merchant, or two genuine charges on the same day).
    result.push(tx);
  }

  if (potentialDuplicates.length > 0) {
    debugLog({ file: 'lib/verification/mergeEngine.ts', method: 'deduplicateTransactions' }, 'mergeEngine', `Found ${potentialDuplicates.length} potential duplicate(s) (keeping all transactions)`);
    // Only the detailed report needs a second similarity calculation for each match.
    if (sensitiveLoggingEnabled()) {
      debugLog({ file: 'lib/verification/mergeEngine.ts', method: 'deduplicateTransactions', sensitive: true },
        'mergeEngine: potential duplicates', potentialDuplicates.map(({ tx, matchedWith }) => ({
          transaction: tx,
          matchedWith,
          similarity: compareTwoStrings(tx.description.toLowerCase(), matchedWith.description.toLowerCase()),
        })));
    }
  }

  return { deduped: result, duplicatesRemoved: 0, potentialDuplicates };
}

function isNearDuplicate(a: ExtractedTransaction, b: ExtractedTransaction): boolean {
  const sameAmount = Math.abs(a.amount - b.amount) < 0.01;
  if (!sameAmount) return false;

  const dateA = new Date(a.date).getTime();
  const dateB = new Date(b.date).getTime();
  const dateDiffMs = Math.abs(dateA - dateB);
  if (dateDiffMs !== 0) return false;

  const similarity = compareTwoStrings(
    a.description.toLowerCase(),
    b.description.toLowerCase(),
  );
  return similarity >= 0.95;
}

function computeDerived(transactions: ExtractedTransaction[]): StatementExtractionData['derived'] {
  let totalDebit = 0;
  let totalCredit = 0;

  for (const tx of transactions) {
    if (tx.type === 'debit') {
      totalDebit += tx.amount;
    } else if (tx.type === 'credit') {
      totalCredit += tx.amount;
    } else {
      throw new Error('Cannot calculate extracted totals without a valid transaction direction');
    }
  }

  return {
    totalDebit: Math.round(totalDebit * 100) / 100,
    totalCredit: Math.round(totalCredit * 100) / 100,
    transactionCount: transactions.length,
  };
}

function computeConfidence(warnings: string[]): number {
  let score = 1.0;

  const dedupWarnings = warnings.filter(w => w.includes('potential duplicate'));
  score -= dedupWarnings.length * 0.05;

  const crossWarnings = warnings.filter(w => w.includes('cross-section'));
  score -= crossWarnings.length * 0.1;

  const validationWarnings = warnings.filter(w => w.includes('validation'));
  score -= validationWarnings.length * 0.15;

  const postWarnings = warnings.filter(
    w => w.includes('previousBalance') || w.includes('balance equation'),
  );
  score -= postWarnings.length * 0.2;

  // Summary extraction failure means critical data is missing
  const summaryWarnings = warnings.filter(w => w.includes('Summary extraction failed'));
  score -= summaryWarnings.length * 0.3;

  // Balance reconciliation failure means transaction data doesn't match statement totals
  const reconciliationWarnings = warnings.filter(w => w.includes('Balance reconciliation'));
  score -= reconciliationWarnings.length * 0.2;

  return Math.max(0, Math.min(1, score));
}

export function mergeOutputs(
  statementType: 'credit_card' | 'bank',
  summary: CCSummary | BankSummary | null,
  txData: TransactionsOutput | null,
  rewardsData: RewardsOutput | null,
  upstreamWarnings: string[],
  failedChunks?: string[],
): StatementExtractionData {
  const warnings: string[] = [...upstreamWarnings];

  if (!summary) {
    warnings.push('Summary extraction failed — summary fields will be null');
  }
  if (!txData) {
    warnings.push('Transaction extraction failed — transaction list will be empty');
  }

  // Guard before deduplication: both direction comparisons and description
  // string operations require valid fields, even for direct merge callers.
  const rawTransactions = (txData?.transactions ?? []).map((transaction, index) => {
    const fields = checkExtractedTransactionFields(transaction);
    if (!fields.ok) throw new Error(`Transaction[${index}]: ${fields.errors.join('; ')}`);
    return transaction.type === fields.type ? transaction : { ...transaction, type: fields.type };
  });

  debugLog({ file: 'lib/verification/mergeEngine.ts', method: 'mergeOutputs' }, 'mergeEngine', `${statementType}: ${rawTransactions.length} transactions from LLM`);

  const { deduped, potentialDuplicates } = deduplicateTransactions(rawTransactions);

  debugLog({ file: 'lib/verification/mergeEngine.ts', method: 'mergeOutputs' }, 'mergeEngine', `${statementType}: ${rawTransactions.length} transactions (${potentialDuplicates.length} potential duplicates flagged, keeping all)`);

  if (potentialDuplicates.length > 0) {
    warnings.push(`Found ${potentialDuplicates.length} potential duplicate transaction(s) — kept all for manual review`);
  }

  const derived = computeDerived(deduped);

  let finalRewards: RewardsOutput | null = null;
  if (statementType === 'credit_card' && rewardsData != null) {
    const checked = validateRewardsOutput(rewardsData);
    if (checked.valid) finalRewards = checked.data;
    else warnings.push(`Rewards extraction: invalid optional values were not used. ${checked.errors.join('; ')}`);
  }
  if (statementType === 'credit_card' && summary && finalRewards) {
    const checked = validateCCSummary(summary);
    // An invalid required summary is still rejected at the bundle boundary;
    // optional rewards must never turn a failed summary into a successful one.
    if (checked.valid && checked.data) {
      const original = checked.data;
      const conflicts: string[] = [];
      const select = (existing: number | null, dedicated: number | null, label: string): number | null => {
        if (dedicated === null) return existing;
        if (existing !== null && existing !== dedicated) conflicts.push(label);
        return dedicated;
      };
      const selectCollection = <T extends ReportedPointsChange | ReportedPointsExpiry>(
        existing: T[] | null | undefined, dedicated: T[] | null | undefined, label: string,
      ): { value?: T[] | null } => {
        if (existing === undefined && dedicated === undefined) return {};
        if (dedicated == null) return { value: existing ?? null };
        if (existing != null && rewardCollectionSignature(existing) !== rewardCollectionSignature(dedicated)) conflicts.push(label);
        // Collections describe the complete reported section. Do not stitch two
        // model passes together and double-count synonymous/overlapping figures.
        return { value: dedicated };
      };
      const changes = selectCollection(original.rewardPoints?.changes, finalRewards.rewardPoints?.changes, 'other points changes');
      const expiry = selectCollection(original.rewardPoints?.expiry, finalRewards.rewardPoints?.expiry, 'reported points expiry');
      const rewardPoints = original.rewardPoints || finalRewards.rewardPoints ? {
        opening: select(original.rewardPoints?.opening ?? null, finalRewards.rewardPoints?.opening ?? null, 'opening points'),
        earned: select(original.rewardPoints?.earned ?? null, finalRewards.rewardPoints?.earned ?? null, 'earned points'),
        redeemed: select(original.rewardPoints?.redeemed ?? null, finalRewards.rewardPoints?.redeemed ?? null, 'redeemed points'),
        closing: select(original.rewardPoints?.closing ?? null, finalRewards.rewardPoints?.closing ?? null, 'closing points'),
        ...(Object.hasOwn(changes, 'value') ? { changes: changes.value } : {}),
        ...(Object.hasOwn(expiry, 'value') ? { expiry: expiry.value } : {}),
      } : null;
      summary = { ...original, cashbackEarned: select(original.cashbackEarned, finalRewards.cashback, 'cashback earned'), rewardPoints };
      if (conflicts.length) warnings.push(`Rewards extraction: values differ from the summary for ${conflicts.join(', ')}. The separate rewards extraction values were used.`);
    }
  }

  let crossWarnings: string[] = [];
  if (summary) {
    if (statementType === 'credit_card' && 'totalDue' in summary) {
      crossWarnings = validateCCCrossSection(summary, deduped);
    } else if (statementType === 'bank' && 'accountNumber' in summary) {
      crossWarnings = validateBankCrossSection(summary, deduped);
    }
  }
  warnings.push(...crossWarnings);

  const confidence = computeConfidence(warnings);

  return {
    statementType,
    summary: summary ?? null,
    transactions: deduped,
    rewards: finalRewards,
    derived,
    meta: {
      warnings,
      confidence,
      failedChunks,
    },
  };
}

//
// CROSS-SECTION VALIDATION
//

export function validateCCCrossSection(
  summary: CCSummary,
  transactions: ExtractedTransaction[]
): string[] {
  const warnings: string[] = [];

  if (!summary || !Array.isArray(transactions) || transactions.length === 0) {
    return warnings;
  }

  const totalDebit = transactions
    .filter((t) => t.type === 'debit')
    .reduce((s: number, t) => s + t.amount, 0);

  const totalCredit = transactions
    .filter((t) => t.type === 'credit')
    .reduce((s: number, t) => s + t.amount, 0);

  // Compare the same debit total used by Review. The billed currency
  // is resolved later, so preserve all supported decimal places here.
  const { amount: expectedDebits } = statementDebitTotal(summary, extractionScale);
  if (expectedDebits !== undefined && expectedDebits > 0) {
    const debitGap = Math.abs(totalDebit - expectedDebits);
    const debitGapPct = debitGap / expectedDebits;

    if (debitGapPct > 0.15) {
      warnings.push(
        `CC cross-section: transaction debits (${totalDebit.toFixed(2)}) differ from ` +
        `summary debits (${expectedDebits}) ` +
        `by ${(debitGapPct * 100).toFixed(1)}% — review extraction`
      );
    }
  }

  // CC credit total vs paymentsReceived (15% tolerance)
  if (
    summary.paymentsReceived !== null &&
    summary.paymentsReceived !== undefined &&
    summary.paymentsReceived > 0
  ) {
    const creditGap = Math.abs(totalCredit - summary.paymentsReceived);
    const creditGapPct = creditGap / summary.paymentsReceived;

    if (creditGapPct > 0.15) {
      warnings.push(
        `CC cross-section: transaction credits (${totalCredit.toFixed(2)}) differ from ` +
        `summary paymentsReceived (${summary.paymentsReceived}) ` +
        `by ${(creditGapPct * 100).toFixed(1)}% — review extraction`
      );
    }
  }

  return warnings;
}

export function validateBankCrossSection(
  summary: BankSummary,
  transactions: ExtractedTransaction[]
): string[] {
  const warnings: string[] = [];

  if (!summary || !Array.isArray(transactions) || transactions.length === 0) {
    return warnings;
  }

  if (
    summary.openingBalance === null ||
    summary.openingBalance === undefined ||
    summary.closingBalance === null ||
    summary.closingBalance === undefined
  ) {
    return warnings;
  }

  const units = (value: number) => minorUnits(value, extractionScale);
  let credits = 0, debits = 0;
  for (const row of transactions) {
    if (row.type === 'credit') credits += units(row.amount);
    if (row.type === 'debit') debits += units(row.amount);
  }
  const closing = units(summary.openingBalance) + credits - debits;
  const difference = Math.abs(closing - units(summary.closingBalance));
  if (difference !== 0) {
    warnings.push(
      `Bank cross-section: openingBalance(${summary.openingBalance}) + ` +
      `credits(${credits / extractionScale}) - debits(${debits / extractionScale}) = ` +
      `${closing / extractionScale}, but closingBalance = ${summary.closingBalance} ` +
      `(diff: ${difference / extractionScale}) — transactions may be incomplete`
    );
  }
  return warnings;
}
