import { parseWithLLMExtended } from "@/lib/parsers/llmParser";
import type {
  StatementParserOptions,
  StatementParserProvider,
} from "./types";

export const llmStatementParserProvider: StatementParserProvider = {
  id: "llm",
  name: "FinSight AI (LLM)",
  supports: () => true,
  parse: (file: File, options: StatementParserOptions) =>
    parseWithLLMExtended(
      file,
      options.onProgress,
      options.password,
      options.statementType,
      options.signal,
    ),
};
