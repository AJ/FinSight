import { useTransactionStore } from "@/lib/store/transactionStore";
import { useCreditCardStore } from "@/lib/store/creditCardStore";
import type { CreditCardStatement } from "@/types/creditCard";
import type { BankStatementSummary } from "@/models/BankStatementSummary";

const D = (s: string) => new Date(s);


export function makeStmt(overrides: Partial<CreditCardStatement>): CreditCardStatement {
  return {
    id: "stmt-1",
    fileName: "cc.pdf",
    parseDate: D("2026-04-02"),
    cardLastFour: "1234",
    cardIssuer: "Visa",
    statementPeriod: { start: D("2026-03-01"), end: D("2026-03-31") },
    statementDate: D("2026-04-01"),
    paymentDueDate: D("2026-04-21"),
    totalDue: 10000,
    minimumDue: 500,
    creditLimit: 50000,
    availableCredit: 40000,
    previousBalance: 9000,
    paymentsReceived: 0,
    purchasesAndCharges: 10000,
    isPaid: false,
    ...overrides,
  };
}

export function makeBankSummary(overrides: Partial<BankStatementSummary>): BankStatementSummary {
  return {
    id: "bank-1",
    accountNumber: null,
    bankName: null,
    statementDate: "2026-04-01",
    openingBalance: 0,
    closingBalance: 5000,
    statementPeriodStart: "2026-03-01",
    statementPeriodEnd: "2026-03-31",
    ...overrides,
  };
}

export function seed({
  bank = [],
  cc = [],
}: {
  bank?: BankStatementSummary[];
  cc?: CreditCardStatement[];
}) {
  useTransactionStore.setState({ bankSummaries: bank, transactions: [], selectedIds: [] });
  useCreditCardStore.setState({ statements: cc });
}
