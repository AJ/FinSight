import { llmStatementParserProvider } from "./llmProvider";
import {
  StatementParserProviderError,
  StatementParserSelectionRequiredError,
  type StatementParserContext,
  type StatementParserOptions,
  type StatementParserProvider,
  type StatementParserResult,
} from "./types";

export interface StatementParserOutcome {
  result: StatementParserResult;
  parserId: string;
  parserName: string;
  fallbackNotice?: string;
}

const externalProviders: StatementParserProvider[] = [];

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; message?: unknown };
  const message =
    typeof candidate.message === "string" ? candidate.message.toLowerCase() : "";
  return (
    candidate.name === "AbortError" ||
    message.includes("cancelled") ||
    message.includes("canceled")
  );
}

export function registerStatementParserProvider(
  provider: StatementParserProvider,
): void {
  if (provider.id === llmStatementParserProvider.id) {
    throw new Error("The LLM provider is reserved as the default parser.");
  }
  if (externalProviders.some((registered) => registered.id === provider.id)) {
    throw new Error(`Parser provider "${provider.id}" is already registered.`);
  }
  externalProviders.push(provider);
}

export async function parseWithStatementProviders(
  file: File,
  options: StatementParserOptions,
): Promise<StatementParserOutcome> {
  const context: StatementParserContext = {
    statementType: options.statementType,
  };
  const fallbackReasons: string[] = [];

  for (const provider of options.skipExternalProviders
    ? []
    : externalProviders) {
    let supported: boolean;
    try {
      supported = await provider.supports(file, context);
    } catch (error) {
      if (isAbortError(error)) throw error;
      fallbackReasons.push(`${provider.name} was unavailable`);
      continue;
    }

    if (!supported) continue;

    try {
      return {
        result: await provider.parse(file, options),
        parserId: provider.id,
        parserName: provider.name,
      };
    } catch (error) {
      if (isAbortError(error)) throw error;
      if (error instanceof StatementParserSelectionRequiredError) {
        throw error;
      }

      const reason =
        error instanceof StatementParserProviderError
          ? error.userMessage
          : `${provider.name} could not parse the statement`;
      fallbackReasons.push(reason);
    }
  }

  const fallbackNotice =
    fallbackReasons.length > 0
      ? `${fallbackReasons.join(" ")} Falling back to ${llmStatementParserProvider.name}.`
      : undefined;
  if (fallbackNotice) options.onFallbackNotice?.(fallbackNotice);

  return {
    result: await llmStatementParserProvider.parse(file, options),
    parserId: llmStatementParserProvider.id,
    parserName: llmStatementParserProvider.name,
    fallbackNotice,
  };
}
