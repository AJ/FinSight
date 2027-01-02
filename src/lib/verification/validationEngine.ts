/**
 * Summary validation.
 * 
 * Validates extracted summary data against schema and business rules.
 */

import { ValidationResult } from '../parsers/retryEngine';
import type { CCSummary, BankSummary } from '../parsers/extractSummary';
import type { TransactionsOutput } from '../parsers/extractTransactions';
import type { RewardsOutput } from '../parsers/extractRewards';
import { ExtractedTransaction } from '@/types/extractedTransaction';
import { debugLog } from '@/lib/utils/debug';
import { parseDate, readSourceDateText } from '@/lib/parsers/dateParser';
import { readStatementDate } from '@/lib/statements/statementDates';
import { endOfDay } from 'date-fns';
import { formatDate } from '@/lib/dateFormatter';
import { isFiniteMonetaryNumber } from '@/lib/parsers/monetaryCell';
import { checkExtractedTransactionFields } from '@/lib/validation/extractedTransactionFields';
import { checkRewardDetails } from '@/lib/creditCard/rewardDetails';

const PAST_SUMMARY_DATES = new Map([
  ['statementDate', 'Statement date'],
  ['statementPeriodStart', 'Statement period start'],
  ['statementPeriodEnd', 'Statement period end'],
  ['closingBalanceDate', 'Closing-balance date'],
]);

/** Import policy, not a general parser rule. Future payment due dates remain valid. */
export function summaryDateErrors(fields: Record<string, unknown>, today = new Date()): string[] {
  if (!Number.isFinite(today.getTime())) return ['Statement dates cannot be validated because the current date is invalid.'];
  const cutoff = endOfDay(today);
  const errors: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value == null) continue;
    const date = typeof value === 'string' ? readStatementDate(value) : null;
    if (!date) {
      errors.push(`summary.${key} is invalid. Expected format: YYYY-MM-DD, DD/MM/YYYY, or MM/DD/YYYY`);
      continue;
    }
    const label = PAST_SUMMARY_DATES.get(key);
    if (label && date > cutoff) {
      errors.push(`${label} (summary.${key}) "${value}" cannot be after today (${formatDate(today)}).`);
    }
  }
  if (typeof fields.statementPeriodStart === 'string' && typeof fields.statementPeriodEnd === 'string') {
    const start = readStatementDate(fields.statementPeriodStart);
    const end = readStatementDate(fields.statementPeriodEnd);
    if (start && end && end < start) errors.push('summary.statementPeriodEnd must be >= statementPeriodStart');
  }
  return errors;
}

// Coerce an LLM-supplied balance value to number | null. Non-numeric values (strings the model
// sometimes returns) collapse to null rather than poisoning downstream arithmetic.
function coerceNullableNumber(value: unknown): number | null {
  return isFiniteMonetaryNumber(value) ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nullableText(value: unknown, path: string, errors: string[]): string | null {
  if (value == null) return null;
  if (typeof value === 'string') return value;
  errors.push(`${path} must be text or null`);
  return null;
}

function nullableNumber(value: unknown, path: string, errors: string[]): number | null {
  if (value == null) return null;
  if (isFiniteMonetaryNumber(value)) return value;
  errors.push(`${path} must be a finite number`);
  return null;
}

function summaryFields(summary: Record<string, unknown>, errors: string[]) {
  return {
    text: (field: string) => nullableText(summary[field], `summary.${field}`, errors),
    number: (field: string) => nullableNumber(summary[field], `summary.${field}`, errors),
  };
}

function checkedRewardPoints(value: unknown, errors: string[], path = 'summary.rewardPoints'): CCSummary['rewardPoints'] {
  if (value == null) return null;
  if (!isRecord(value)) {
    errors.push(`${path} must be an object or null`);
    return null;
  }
  const details = checkRewardDetails(value, path);
  errors.push(...details.errors);
  return {
    opening: nullableNumber(value.opening, `${path}.opening`, errors),
    earned: nullableNumber(value.earned, `${path}.earned`, errors),
    redeemed: nullableNumber(value.redeemed, `${path}.redeemed`, errors),
    closing: nullableNumber(value.closing, `${path}.closing`, errors),
    ...details.data,
  };
}

/** Optional extraction still needs a checked shape; failure is handled by its caller. */
export function validateRewardsOutput(value: unknown): ValidationResult<RewardsOutput> {
  if (!isRecord(value)) return { valid: false, errors: ['rewards must be an object'], warnings: [], data: null };
  if (!Object.hasOwn(value, 'cashback') && !Object.hasOwn(value, 'rewardPoints')) {
    return { valid: false, errors: ['rewards must contain cashback or rewardPoints; use null when unknown'], warnings: [], data: null };
  }
  const errors: string[] = [];
  const cashback = nullableNumber(value.cashback, 'rewards.cashback', errors);
  if (cashback !== null && cashback < 0) errors.push('rewards.cashback must be >= 0');
  const rewardPoints = checkedRewardPoints(value.rewardPoints, errors, 'rewards.rewardPoints');
  return { valid: errors.length === 0, errors, warnings: [], data: errors.length ? null : { cashback, rewardPoints } };
}

function checkedBalanceCandidates(value: unknown, errors: string[]): CCSummary['previousBalanceCandidates'] {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    errors.push('summary.previousBalanceCandidates must be an array');
    return undefined;
  }
  const candidates: NonNullable<CCSummary['previousBalanceCandidates']> = [];
  value.forEach((candidate: unknown, index) => {
    const path = `summary.previousBalanceCandidates[${index}]`;
    if (!isRecord(candidate)) { errors.push(`${path} must be an object`); return; }
    if (typeof candidate.label !== 'string') errors.push(`${path}.label must be text`);
    if (!isFiniteMonetaryNumber(candidate.value)) errors.push(`${path}.value must be a finite number`);
    if (typeof candidate.label === 'string' && isFiniteMonetaryNumber(candidate.value)) {
      candidates.push({ label: candidate.label, value: candidate.value });
    }
  });
  return candidates;
}

/**
 * Validate CC summary.
 */
export function validateCCSummary(summary: unknown, today = new Date()): ValidationResult<CCSummary> {
  if (!isRecord(summary)) {
    return {
      valid: false,
      errors: [summary == null ? 'Summary is missing' : 'Summary must be an object'],
      warnings: [],
      data: null
    };
  }

  const errors: string[] = [];
  const warnings: string[] = [];
  const read = summaryFields(summary, errors);
  const candidates = checkedBalanceCandidates(summary.previousBalanceCandidates, errors);
  const s: CCSummary = {
    cardIssuer: read.text('cardIssuer'), cardLastFour: read.text('cardLastFour'), cardHolder: read.text('cardHolder'),
    statementDate: read.text('statementDate'), paymentDueDate: read.text('paymentDueDate'),
    statementPeriodStart: read.text('statementPeriodStart'), statementPeriodEnd: read.text('statementPeriodEnd'),
    totalDue: read.number('totalDue'), minimumDue: read.number('minimumDue'), creditLimit: read.number('creditLimit'),
    availableCredit: read.number('availableCredit'), previousBalance: read.number('previousBalance'),
    paymentsReceived: read.number('paymentsReceived'), purchasesAndCharges: read.number('purchasesAndCharges'),
    interestCharged: read.number('interestCharged'), lateFee: read.number('lateFee'), otherCharges: read.number('otherCharges'),
    ...(summary.financeCharges == null ? {} : { financeCharges: read.number('financeCharges') }),
    cashbackEarned: read.number('cashbackEarned'), rewardPoints: checkedRewardPoints(summary.rewardPoints, errors),
    ...(candidates === undefined ? {} : { previousBalanceCandidates: candidates }),
  };

  // A suffix is an identifier. Preserve leading zeroes and never turn a
  // malformed value into a plausible card by taking its last four characters.
  if (s.cardLastFour != null && !/^[0-9]{4}$/.test(s.cardLastFour)) {
    errors.push('summary.cardLastFour must be exactly four digits as text or null');
  }

  errors.push(...summaryDateErrors({ statementDate: s.statementDate, paymentDueDate: s.paymentDueDate,
    statementPeriodStart: s.statementPeriodStart, statementPeriodEnd: s.statementPeriodEnd }, today));

  // Numeric type + range checks
  const ccNumericFields: [string, number | null][] = [
    ['totalDue', s.totalDue],
    ['minimumDue', s.minimumDue],
    ['creditLimit', s.creditLimit],
    ['availableCredit', s.availableCredit],
    ['previousBalance', s.previousBalance],
    ['paymentsReceived', s.paymentsReceived],
    ['purchasesAndCharges', s.purchasesAndCharges],
    ['interestCharged', s.interestCharged],
    ['lateFee', s.lateFee],
    ['otherCharges', s.otherCharges],
    ['financeCharges', s.financeCharges ?? null],
    ['cashbackEarned', s.cashbackEarned],
  ];

  for (const [name, value] of ccNumericFields) {
    if (value !== null && value < 0) errors.push(`summary.${name} must be >= 0`);
  }

  // Cross-field logical checks
  if (
    s.totalDue !== null && s.totalDue !== undefined &&
    s.minimumDue !== null && s.minimumDue !== undefined &&
    s.totalDue < s.minimumDue
  ) {
    errors.push('summary.totalDue must be >= minimumDue');
  }

  if (
    s.availableCredit !== null && s.availableCredit !== undefined &&
    s.creditLimit !== null && s.creditLimit !== undefined &&
    s.availableCredit > s.creditLimit
  ) {
    errors.push('summary.availableCredit must be <= creditLimit');
  }

  // Over-limit previousBalance is often legitimate (fees, interest, over-limit spending),
  // so a strict exceedance is a warning, not a hard error. A field-swap extraction mistake
  // usually makes previousBalance EQUAL creditLimit (which passes below); strict exceedance
  // is more plausibly a real over-limit balance. Keep it as a warning so the signal surfaces
  // without triggering retries that would push the model to corrupt a correct value.
  if (
    s.previousBalance !== null && s.previousBalance !== undefined &&
    s.creditLimit !== null && s.creditLimit !== undefined &&
    s.previousBalance > s.creditLimit
  ) {
    warnings.push(
      'summary.previousBalance > creditLimit — possibly a wrong field extracted ' +
      '(creditLimit or availableCredit grabbed instead), but may be a legitimate over-limit balance'
    );
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    data: errors.length === 0 ? s : null
  };
}

/**
 * Validate bank summary.
 */
export function validateBankSummary(summary: unknown, today = new Date()): ValidationResult<BankSummary> {
  if (!isRecord(summary)) {
    return {
      valid: false,
      errors: [summary == null ? 'Summary is missing' : 'Summary must be an object'],
      warnings: [],
      data: null
    };
  }

  const errors: string[] = [];
  const read = summaryFields(summary, errors);
  const s: BankSummary = {
    accountNumber: read.text('accountNumber'), accountHolderName: read.text('accountHolderName'),
    bankName: read.text('bankName'), accountType: read.text('accountType'),
    statementDate: read.text('statementDate'), closingBalanceDate: read.text('closingBalanceDate'),
    statementPeriodStart: read.text('statementPeriodStart'), statementPeriodEnd: read.text('statementPeriodEnd'),
    openingBalance: read.number('openingBalance'), closingBalance: read.number('closingBalance'),
  };

  // Date format checks - validate and convert to Date objects
  const dateFields = {
    statementDate: s.statementDate,
    statementPeriodStart: s.statementPeriodStart,
    statementPeriodEnd: s.statementPeriodEnd,
    closingBalanceDate: s.closingBalanceDate,
  };

  errors.push(...summaryDateErrors(dateFields, today));

  // Readers check finite numbers; negative bank balances remain valid overdrafts.

  // Full bank reconciliation is checked once transaction totals are available.
  // Ordinary running balances are not opening/closing statement endpoints.

  return {
    valid: errors.length === 0,
    errors,
    warnings: [],
    data: errors.length === 0 ? s : null
  };
}

/**
 * Validate transactions output.
 */
export interface DateValidatedTransaction {
  readonly transaction: ExtractedTransaction;
  readonly date: Date;
}

interface TransactionValidationResult extends ValidationResult<TransactionsOutput> {
  /** Positions in the original reply, before removing balances and totals. */
  readonly responseIndexes: readonly number[];
  /** Internal validation evidence, separate from the raw model-output DTO. */
  readonly datedTransactions: readonly DateValidatedTransaction[];
}

export function validateTransactions(data: unknown): TransactionValidationResult {
  // Handle both raw array and wrapped object { transactions: [...] }
  const normalized = Array.isArray(data)
    ? { transactions: data }
    : (data as TransactionsOutput);

  if (!normalized || !Array.isArray(normalized.transactions)) {
    return {
      valid: false,
      errors: ['transactions must be an array'],
      warnings: [],
      data: { transactions: [] },
      datedTransactions: [],
      responseIndexes: [],
    };
  }

  const errors: string[] = [];
  const warnings: string[] = [];
  const validTxns: ExtractedTransaction[] = [];
  const datedTransactions: DateValidatedTransaction[] = [];
  const responseIndexes: number[] = [];

  for (const field of ['openingBalance', 'closingBalance'] as const) {
    const value = isRecord(data) ? data[field] : undefined;
    if (value != null && !isFiniteMonetaryNumber(value)) errors.push(`${field} must be a finite number`);
  }

  // Noise row patterns to reject - must match ENTIRE description exactly
  const NOISE_ROW_PATTERNS = [
    /^opening\s+balance\s*$/i,
    /^closing\s+balance\s*$/i,
    /^balance\s+(b\/f|brought\s+forward|c\/f|carried\s+forward)\s*$/i,
    /^total\s+(debit|credit|purchases|payments|charges)\s*$/i,
    /^sub[\s\-]?total\s*$/i,
    /^total\s+.*\s+for\s+the\s+period\s*$/i,
    /^total\s+.*\s+for\s+the\s+month\s*$/i
  ];

  for (let i = 0; i < normalized.transactions.length; i++) {
    const row: unknown = normalized.transactions[i];
    if (!isRecord(row)) {
      errors.push(`Transaction[${i}]: must be an object`);
      continue;
    }
    const tx = row as Partial<ExtractedTransaction>;

    // Date format check - LLM returns string
    if (!tx.date) {
      errors.push(`Transaction[${i}]: date is missing`);
      continue;
    }

    // Keep the raw text for extraction diagnostics, but carry the parsed result
    // separately so transaction creation cannot reinterpret it with another parser.
    if (typeof tx.date !== 'string') {
      errors.push(`Transaction[${i}]: date must be a string`);
      continue;
    }

    const parsed = parseDate(tx.date);
    if (parsed === null) {
      errors.push(`Transaction[${i}]: date "${tx.date}" is invalid or has an unsupported format. Required extraction output is YYYY-MM-DD with a valid calendar month and day. Re-read the transaction's source date using the statement-wide date-order guidance in this request. If none is supplied, use explicit format labels or the pattern established by all transaction dates in the supplied input/chunk. Do not guess or blindly swap date components.`);
      continue;
    }

    // Amount check
    if (!isFiniteMonetaryNumber(tx.amount)) {
      errors.push(`Transaction[${i}]: amount is not a valid number`);
      continue;
    }

    if (tx.amount <= 0) {
      errors.push(`Transaction[${i}]: amount must be > 0, got ${tx.amount}`);
      continue;
    }

    if (tx.originalAmount != null && !isFiniteMonetaryNumber(tx.originalAmount)) {
      errors.push(`Transaction[${i}]: originalAmount must be a finite number`);
      continue;
    }

    if (tx.balance != null && !isFiniteMonetaryNumber(tx.balance)) {
      errors.push(`Transaction[${i}]: balance must be a finite number`);
      continue;
    }

    // Our extraction formatter joins columns with "||" before feeding the text to the LLM.
    // If a returned field still contains "||", the model failed to split the columns and
    // merged adjacent ones (e.g. swallowed the amount column into the description). Reject
    // the row so retryEngine re-prompts with this feedback — do not silently carry the
    // merged value through. Real narration never contains "||".
    if (typeof tx.description === 'string' && tx.description.includes('||')) {
      errors.push(
        `Transaction[${i}]: description "${tx.description}" contains the "||" column delimiter — each || column maps to exactly one field, do not merge columns`,
      );
      continue;
    }

    // Noise row rejection - only reject if description EXACTLY matches pattern
    if (typeof tx.description === 'string' && NOISE_ROW_PATTERNS.some(p => p.test(tx.description!.trim()))) {
      // Observability: the opening/closing balance rows live in the transaction table for many
      // statements, and the transaction regime (column-extracted) is more reliable than the
      // summary section (whose label/value grid scrambles under PDF text flattening). Log these
      // before dropping so we can confirm the extracted amount/type before wiring them in as a
      // recovery source for the summary pass.
      const descLower = tx.description.trim().toLowerCase();
      if (/^opening\s+balance/.test(descLower) || /^closing\s+balance/.test(descLower)) {
        debugLog({ file: 'lib/verification/validationEngine.ts', method: 'validateTransactions', sensitive: true }, 'validation: balance row dropped', {
          description: tx.description,
          amount: tx.amount,
          type: tx.type,
          subType: tx.transactionSubType,
        });
      }
      warnings.push(`Transaction[${i}]: "${tx.description}" looks like a balance/total row — skipped`);
      continue;
    }

    const fields = checkExtractedTransactionFields(tx);
    if (!fields.ok) {
      errors.push(...fields.errors.map(error => `Transaction[${i}]: ${error}`));
      continue;
    }

    // Cross-field consistency: originalCurrency and originalAmount must be both present or both absent
    const hasCurrency = tx.originalCurrency != null;
    const hasAmount = tx.originalAmount != null;
    if (hasCurrency && !hasAmount) {
      warnings.push(`Transaction[${i}] (${tx.date}, ${tx.description}, ₹${tx.amount}): originalCurrency "${tx.originalCurrency}" set but originalAmount is missing`);
    } else if (hasAmount && !hasCurrency) {
      warnings.push(`Transaction[${i}] (${tx.date}, ${tx.description}, ₹${tx.amount}): originalAmount ${tx.originalAmount} set but originalCurrency is missing`);
    }

    // International transactions should have original currency
    if (tx.isInternationalTransaction === true && !hasCurrency) {
      warnings.push(`Transaction[${i}] (${tx.date}, ${tx.description}, ₹${tx.amount}): marked as international but missing originalCurrency`);
    }

    // Overlapping chunks are compared before transaction creation. Remove unusable
    // scores here so they cannot win that comparison. Keep the raw reply intact.
    if (tx.confidence != null && fields.confidence === undefined) {
      warnings.push(`Transaction[${i}]: ignored invalid extraction confidence. Expected a number from 0 to 1.`);
    }
    const sourceDateText = readSourceDateText(tx.sourceDateText);
    const accepted = tx.type === fields.type && tx.sourceDateText === sourceDateText && tx.confidence === fields.confidence
      ? tx as ExtractedTransaction
      : { ...tx, type: fields.type, sourceDateText, confidence: fields.confidence } as ExtractedTransaction;
    validTxns.push(accepted);
    responseIndexes.push(i);
    datedTransactions.push({ transaction: accepted, date: parsed });
  }

  debugLog({ file: 'lib/verification/validationEngine.ts', method: 'validateTransactions' }, 'Transaction validation completed', {
    acceptedCount: validTxns.length,
    errorCount: errors.length,
    warningCount: warnings.length,
  });
  if (errors.length > 0) {
    debugLog({ file: 'lib/verification/validationEngine.ts', method: 'validateTransactions', sensitive: true }, 'validation: errors', errors);
  }
  if (warnings.length > 0) {
    debugLog({ file: 'lib/verification/validationEngine.ts', method: 'validateTransactions', sensitive: true }, 'validation: warnings', warnings);
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    datedTransactions,
    responseIndexes,
    data: {
      transactions: validTxns,
      openingBalance: coerceNullableNumber((normalized as Record<string, unknown>).openingBalance),
      closingBalance: coerceNullableNumber((normalized as Record<string, unknown>).closingBalance),
      // Header side-channel (row-identity spec §3): the transactions pass reads the
      // echoed header line from this field. String or null — anything else is dropped.
      tableHeader: typeof (normalized as Record<string, unknown>).tableHeader === 'string'
        ? (normalized as Record<string, unknown>).tableHeader as string
        : null,
    }
  };
}
