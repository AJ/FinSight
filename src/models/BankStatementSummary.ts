export interface BankStatementSummary {
  id: string;
  accountNumber: string | null;
  bankName: string | null;
  statementDate: string | null;
  closingBalanceDate?: string | null;
  lastTransactionDate?: string | null;
  openingBalance: number | null;
  closingBalance: number | null;
  statementPeriodStart: string | null;
  statementPeriodEnd: string | null;
  sourceFileHash?: string;
}
