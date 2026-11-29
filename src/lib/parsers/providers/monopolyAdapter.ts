import {
  Category,
  Currency,
  ParsedStatement,
  SourceType,
  Transaction,
  TransactionType,
} from "@/types";
import { getCurrencyByCode } from "@/lib/currencyFormatter";
import type { StatementType } from "@/types/creditCard";
import { findSupportedMonopolyBank } from "./monopolyBanks";
import type { MonopolyStatement } from "./monopolySchema";
import type { StatementParserResult } from "./types";

function mapDate(value: string | null | undefined): Date {
  if (!value) {
    throw new Error("Monopoly returned a transaction without a date.");
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error("Monopoly returned an invalid transaction date.");
  }
  return date;
}

function mapCurrency(code: string | null | undefined, fallback: Currency): Currency {
  if (!code) return fallback;
  return getCurrencyByCode(code) ?? { code, symbol: code, name: code };
}

export function adaptMonopolyStatement(
  statement: MonopolyStatement,
  fileName: string,
  fallbackCurrency: Currency,
): StatementParserResult {
  const statementType: StatementType =
    statement.statement_type === "credit" ? "credit_card" : "bank";
  const sourceType =
    statementType === "credit_card" ? SourceType.CreditCard : SourceType.Bank;
  const bank = findSupportedMonopolyBank(statement.bank);

  const transactions = statement.transactions.map((transaction) => {
    const localCurrency = mapCurrency(transaction.currency, fallbackCurrency);
    return new Transaction(
      transaction.id,
      mapDate(transaction.transaction_date ?? transaction.posting_date),
      transaction.description.trim() || "Transaction",
      Math.abs(transaction.amount),
      transaction.direction === "credit"
        ? TransactionType.Credit
        : TransactionType.Debit,
      Category.fromId("other") ?? Category.fromId(Category.DEFAULT_ID)!,
      transaction.balance ?? undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      sourceType,
      undefined,
      sourceType === SourceType.CreditCard ? bank?.name ?? statement.bank : undefined,
      undefined,
      undefined,
      localCurrency,
    );
  });

  const parsedStatement: ParsedStatement = {
    transactions,
    format: "pdf",
    fileName,
    parseDate: new Date(),
  };

  return {
    statement: parsedStatement,
    currency: transactions[0]?.localCurrency ?? fallbackCurrency,
    statementType,
  };
}
