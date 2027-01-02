/**
 * Summary extraction pass.
 * 
 * Extracts high-level financial fields from statement.
 * CC: totalDue, minimumDue, creditLimit, previousBalance, etc.
 * Bank: openingBalance, closingBalance, account info, etc.
 */

import { CC_SUMMARY_PROMPT, BANK_SUMMARY_PROMPT } from './prompts';
import type { RewardPoints } from './extractRewards';

export interface CCSummary {
  cardLastFour: string | null;
  cardIssuer: string | null;
  cardHolder: string | null;
  statementPeriodStart: string | null;
  statementPeriodEnd: string | null;
  statementDate: string | null;
  paymentDueDate: string | null;
  totalDue: number | null;
  minimumDue: number | null;
  creditLimit: number | null;
  availableCredit: number | null;
  previousBalance: number | null;
  paymentsReceived: number | null;
  purchasesAndCharges: number | null;
  interestCharged: number | null;
  lateFee: number | null;
  otherCharges: number | null;
  // The reported combined figure can overlap interest and fees.
  financeCharges?: number | null;
  cashbackEarned: number | null;
  rewardPoints: RewardPoints | null;
  previousBalanceCandidates?: Array<{ label: string; value: number }>;  // For debugging extraction strategy
}

export interface BankSummary {
  statementDate: string | null;
  closingBalanceDate?: string | null;
  statementPeriodStart: string | null;
  statementPeriodEnd: string | null;
  accountNumber: string | null;
  accountHolderName: string | null;
  bankName: string | null;
  accountType: string | null;
  openingBalance: number | null;
  closingBalance: number | null;
}

export type Summary = CCSummary | BankSummary;

/**
 * Build summary extraction prompt.
 *
 * DW-22: Summary fields can appear between transactions. Keep the full text
 * until extraction can preserve those fields across chunks. A summary that
 * exceeds the model context still stops the import.
 */
export function buildSummaryPrompt(
  normalizedText: string,
  statementType: 'credit_card' | 'bank',
  bankName?: string | null,
): string {
  const bankContext = bankName ? ` issued by ${bankName.toUpperCase()}` : '';
  const promptTemplate = statementType === 'credit_card'
    ? CC_SUMMARY_PROMPT
    : BANK_SUMMARY_PROMPT;

  // Substitute once so dollar sequences and placeholder names in either input stay literal.
  return promptTemplate.replace(/\{RAW_TEXT\}|\{BANK_CONTEXT\}/g,
    token => token === '{RAW_TEXT}' ? normalizedText : bankContext);
}
