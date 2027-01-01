/**
 * Transaction extraction prompt + output type.
 *
 * Builds the prompt that asks the LLM to extract individual transaction rows,
 * and defines the TransactionsOutput shape. The actual LLM call and response
 * parsing happen in pipeline.ts (processBank / processCreditCard).
 */

import type { ExtractedTransaction } from '@/types/extractedTransaction';
import { CC_TRANSACTIONS_PROMPT, BANK_TRANSACTIONS_PROMPT } from './prompts';
import type { StatementDateOrderEvidence } from './dateParser';


function dateOrderInstruction(evidence: StatementDateOrderEvidence): string {
  const heading = 'STATEMENT-WIDE DATE GUIDANCE (from the full source statement, before chunking):';
  const output = 'Return date fields as YYYY-MM-DD and copy the original date cell into sourceDateText (including its time if present). Do not replace sourceDateText with your normalized date. If source text exists but its order is unresolved, retain the transaction with your best-effort valid interpretation; the app flags its uncertainty. Never invent a date for a row with no source date, or omit a row solely because two valid date interpretations are possible. Do not use issuer country, bank name, currency or merchant locations to claim the date order is established.';
  const lines = [heading];
  if (evidence.dotted) {
    const dotted = evidence.dotted;
    if (dotted.kind === 'determined') {
      const format = dotted.order === 'MDY' ? 'MM.DD.YYYY' : 'DD.MM.YYYY';
      lines.push(`For dotted dates use ${format}, including short years. Source evidence: ${JSON.stringify(dotted.example.source)} means ${dotted.example.normalized}. Apply this even when that example is outside this chunk.`);
    } else if (dotted.kind === 'conflicting') {
      lines.push(`Dotted dates have CONFLICTING evidence: ${dotted.dmyExample.source} and ${dotted.mdyExample.source}. Neither order is established.`);
    } else {
      lines.push('Dotted date order is UNKNOWN. Retain a best-effort interpretation unless the printed format resolves it.');
    }
    if (evidence.kind !== 'unknown' || evidence.reason !== 'no_usable_numeric_dates') {
      lines.push('For slash, hyphen or space separators only: ' + regularDateInstruction(evidence));
    }
  } else {
    lines.push(regularDateInstruction(evidence));
  }
  return [...lines, output].join('\n');
}

function regularDateInstruction(evidence: StatementDateOrderEvidence): string {
  if (evidence.kind === 'determined') {
    const order = evidence.order === 'DMY' ? 'day/month/year (DD/MM/YYYY)' : 'month/day/year (MM/DD/YYYY)';
    return `Numeric source dates establish ${order}. Source evidence: ${JSON.stringify(evidence.example.source)} means ${evidence.example.normalized}. Apply this order consistently to ambiguous numeric dates in this request, even when the supporting source date is outside this chunk. If an explicit printed format label disagrees, treat it as conflicting evidence rather than silently overriding it.`;
  }
  if (evidence.kind === 'conflicting') {
    return `Numeric source dates have CONFLICTING order evidence: ${JSON.stringify(evidence.dmyExample.source)} supports day/month/year, while ${JSON.stringify(evidence.mdyExample.source)} supports month/day/year. Neither order is established. Do not present a majority or default interpretation as proven.`;
  }
  const reason = evidence.reason === 'ambiguous_numeric_dates'
    ? 'All usable numeric source dates are ambiguous.' : 'No usable day/month numeric source dates establish an order.';
  return `Source numeric date order is UNKNOWN. ${reason} Use an explicit printed date-format label if one establishes the order. Otherwise retain a valid best-effort interpretation and the original sourceDateText for review. Written months and other independently unambiguous source dates remain interpretable.`;
}

export interface TransactionsOutput {
  transactions: ExtractedTransaction[];
  // Side-channel: bank statements only. The transaction pass reads opening/closing balance
  // from the labelled boundary rows of the transaction table. Absent for credit-card statements
  // and for error/middle-chunk outputs.
  openingBalance?: number | null;
  closingBalance?: number | null;
  // Side-channel: the transaction table's header line, copied exactly (including
  // its leading line number) by the model in the first chunk that sees it. Used
  // to inject the header into later chunks on the fallback path (no table
  // geometry). Null when no header row was visible in the chunk.
  tableHeader?: string | null;
  _debug?: {
    totalCount: number;
    droppedTransactions: Array<{
      reason: string;
      rawText: string;
    }>;
  };
}

/**
 * Build transaction extraction prompt.
 */
export function buildTransactionsPrompt(
  normalizedText: string,
  statementType: 'credit_card' | 'bank',
  bankName?: string | null,
  dateOrderEvidence?: StatementDateOrderEvidence,
): string {
  const bankContext = bankName ? ` issued by ${bankName.toUpperCase()}` : '';
  const promptTemplate = statementType === 'credit_card'
    ? CC_TRANSACTIONS_PROMPT
    : BANK_TRANSACTIONS_PROMPT;

  // Substitute only template placeholders, never text supplied by the issuer or statement.
  const prompt = promptTemplate.replace(/\{BANK_CONTEXT\}|\{RAW_TEXT\}/g,
    placeholder => placeholder === '{BANK_CONTEXT}' ? bankContext : normalizedText);
  return dateOrderEvidence ? `${dateOrderInstruction(dateOrderEvidence)}\n\n${prompt}` : prompt;
}
