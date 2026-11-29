import { monopolyStatementParserProvider } from "./monopolyProvider";
import { registerStatementParserProvider } from "./registry";

registerStatementParserProvider(monopolyStatementParserProvider);

export { parseWithStatementProviders, registerStatementParserProvider } from "./registry";
export type {
  StatementParserContext,
  StatementParserOptions,
  StatementParserProvider,
  StatementParserResult,
} from "./types";
export {
  StatementParserProviderError,
  StatementParserSelectionRequiredError,
} from "./types";
