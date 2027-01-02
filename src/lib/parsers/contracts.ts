import type { StatementFormat, Currency, Transaction } from "@/types";
import type { StatementType } from "@/types/creditCard";
import type { LLMRuntimeConfig } from "@/lib/llm/types";
import type { BankSummary, CCSummary, Summary } from "./extractSummary";
import type { StatementTableInfo } from "./extraction/extractionTypes";
import type { StatementDateOrderEvidence } from './dateParser';

export const CARD_IDENTIFICATION_WARNING =
  'The last four digits of the credit card could not be extracted reliably. Transactions have been imported without this information.';

export interface BankVerificationInputs {
  kind: "bank";
  rawText: string;
  transactions: Transaction[];
  meta: {
    openingBalance?: number;
    closingBalance?: number;
    currency?: string;
  };
  summary?: BankSummary | null;
}

export interface CreditCardVerificationInputs {
  kind: "credit_card";
  rawText: string;
  transactions: Transaction[];
  meta: {
    previousBalance?: number;
    totalDue?: number;
    paymentsReceived?: number;
    purchasesAndCharges?: number;
    interestCharged?: number;
    lateFee?: number;
    otherCharges?: number;
    financeCharges?: number;
    cashbackEarned?: number;
    currency?: string;
  };
  summary?: CCSummary | null;
}

export type VerificationInputs = BankVerificationInputs | CreditCardVerificationInputs;

export interface ParsingError {
  rowIndex: number;
  rawRow: Record<string, unknown>;
  errorMessage: string;
  /** Human-readable source location; CSV record indexes are not physical lines. */
  location?: string;
}

export interface ExtractionFailure {
  location: string;
  reason: string;
}

export interface ExtractionBundle {
  transactions: Transaction[];
  currency: Currency | null;
  format: StatementFormat;
  fileName: string;
  parseDate: Date;
  statementType: StatementType | null;
  statementSummary?: Summary | null;
  verificationInputs?: VerificationInputs;
  dateOrderEvidence?: StatementDateOrderEvidence;
  warnings: string[];
  errors: string[];
  parsingErrors: ParsingError[];
  rawText?: string;
  sourceMetadata?: {
    failedChunks?: string[];
    extractionFailures?: ExtractionFailure[];
    sourceFileHash?: string;
  };
}

export interface ExtractStatementBundleFromFileInput {
  file: File;
  defaultCurrency: Currency;
  password?: string;
  statementType?: StatementType;
  onProgress?: (status: string) => void;
  signal?: AbortSignal;
  llmConfig?: LLMRuntimeConfig;
}

export interface ExtractStatementBundleFromRawTextInput {
  rawText: string;
  /** Geometry-located transaction tables (PDF path only). Line indexes are into `rawText`. */
  tables?: StatementTableInfo[];
  defaultCurrency: Currency;
  fileName: string;
  format: StatementFormat;
  statementType?: StatementType;
  signal?: AbortSignal;
  llmConfig: LLMRuntimeConfig;
}
