import type { ExtendedParseResult } from "@/lib/parsers/llmParser";

export interface StatementParserContext {
  statementType?: "bank" | "credit_card";
}

export interface StatementParserOptions extends StatementParserContext {
  onProgress?: (status: string) => void;
  onFallbackNotice?: (message: string) => void;
  password?: string;
  signal?: AbortSignal;
  bankId?: string;
  skipExternalProviders?: boolean;
}

export type StatementParserResult = Pick<
  ExtendedParseResult,
  "statement" | "currency" | "statementType"
> &
  Partial<Pick<ExtendedParseResult, "rawText" | "ccStatement" | "verification">>;

export interface StatementParserProvider {
  id: string;
  name: string;
  supports(
    file: File,
    ctx: StatementParserContext,
  ): boolean | Promise<boolean>;
  parse(
    file: File,
    opts: StatementParserOptions,
  ): Promise<StatementParserResult>;
}

export class StatementParserProviderError extends Error {
  constructor(
    message: string,
    public readonly userMessage: string,
  ) {
    super(message);
    this.name = "StatementParserProviderError";
  }
}

export class StatementParserSelectionRequiredError extends Error {
  constructor(
    public readonly providerId: string,
    public readonly choices: Array<{ id: string; name: string }>,
  ) {
    super("A parser selection is required.");
    this.name = "StatementParserSelectionRequiredError";
  }
}
