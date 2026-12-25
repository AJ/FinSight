import type { Currency, Transaction } from "@/types";
import type { CreditCardStatement, StatementType } from "@/types/creditCard";
import type { VerificationReport } from "@/lib/verification/verificationEngine";
import type { Summary } from "@/lib/parsers/extractSummary";
import type { BankStatementSummary } from "@/models/BankStatementSummary";
import type { ExtractionFailure } from "@/lib/parsers/contracts";

export interface ReviewSessionPayload {
  transactions: Transaction[];
  // Preserve pre-review categories while the editable transactions are autosaved.
  readonly originalCategoryIds?: Readonly<Record<string, string>>;
  currency: Currency;
  format: "csv" | "pdf" | "xlsx" | "xls";
  statementType: StatementType | null;
  fileName: string;
  parseDate: Date;
  statementSummary?: Summary | null;
  verificationReport?: VerificationReport;
  warnings: string[];
  /** UI preference for this pending import only; a new import starts visible. */
  dateNoticeHidden?: boolean;
  sourceMetadata?: {
    failedChunks?: string[];
    /** Unresolved source failures, not editable transaction classification issues. */
    extractionFailures?: ExtractionFailure[];
    sourceFileHash?: string;
    isDuplicateImport?: boolean;
  };
}

export interface ReviewFinalizeResult {
  importedCount: number;
  skippedCount: number;
  ruleWarning?: string;
  learnedRuleUpdates: number;
  postImportJobsTriggered: string[];
  warnings: string[];
}

export interface ReviewFinalizeDependencies {
  addTransactions: (transactions: Transaction[], options?: { skipDedup?: boolean }) => Transaction[];
  addCreditCardStatement?: (statement: CreditCardStatement) => void;
  addBankSummary?: (summary: BankStatementSummary) => void;
}
