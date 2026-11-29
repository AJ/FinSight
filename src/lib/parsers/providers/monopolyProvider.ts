import { useSettingsStore } from "@/lib/store/settingsStore";
import { adaptMonopolyStatement } from "./monopolyAdapter";
import {
  MonopolyApiResponseSchema,
  MonopolyStatusSchema,
} from "./monopolySchema";
import {
  StatementParserProviderError,
  StatementParserSelectionRequiredError,
  type StatementParserProvider,
} from "./types";

export const monopolyStatementParserProvider: StatementParserProvider = {
  id: "monopoly",
  name: "Monopoly",
  supports: async (file) => {
    if (!file.name.toLowerCase().endsWith(".pdf")) return false;
    const response = await fetch("/api/monopoly/status", { cache: "no-store" });
    if (!response.ok) {
      throw new StatementParserProviderError(
        "Monopoly status could not be checked.",
        "Monopoly availability could not be checked.",
      );
    }

    const status = MonopolyStatusSchema.safeParse(await response.json());
    if (!status.success) {
      throw new StatementParserProviderError(
        "Monopoly status response was invalid.",
        "Monopoly availability could not be checked.",
      );
    }
    if (!status.data.reachable) {
      throw new StatementParserProviderError(
        "Monopoly is not reachable.",
        "Monopoly is unavailable. Check MONOPOLY_BIN. Falling back to FinSight AI.",
      );
    }
    return true;
  },
  parse: async (file, options) => {
    options.onProgress?.("Parsing PDF via Monopoly...");
    const formData = new FormData();
    formData.append("file", file);
    if (options.password) formData.append("password", options.password);
    if (options.bankId) formData.append("bankId", options.bankId);

    const response = await fetch("/api/monopoly/parse", {
      method: "POST",
      body: formData,
      signal: options.signal,
    });

    let responseBody: unknown;
    try {
      responseBody = await response.json();
    } catch {
      throw new StatementParserProviderError(
        "Monopoly returned an invalid response.",
        "Monopoly returned an invalid response. Falling back to the LLM parser.",
      );
    }

    const parsedResponse = MonopolyApiResponseSchema.safeParse(responseBody);
    if (!parsedResponse.success) {
      throw new StatementParserProviderError(
        "Monopoly response did not match the expected schema.",
        "Monopoly returned an unsupported response. Falling back to the LLM parser.",
      );
    }

    if (!parsedResponse.data.ok) {
      if (
        parsedResponse.data.code === "BANK_UNKNOWN" &&
        parsedResponse.data.choices
      ) {
        throw new StatementParserSelectionRequiredError(
          "monopoly",
          parsedResponse.data.choices,
        );
      }
      throw new StatementParserProviderError(
        parsedResponse.data.code,
        parsedResponse.data.message,
      );
    }

    const adapted = adaptMonopolyStatement(
      parsedResponse.data.statement,
      file.name,
      useSettingsStore.getState().currency,
    );
    if (
      options.statementType &&
      options.statementType !== adapted.statementType
    ) {
      throw new StatementParserProviderError(
        "Monopoly statement type did not match the user's selection.",
        "The statement type did not match the selection. Falling back to the LLM parser.",
      );
    }
    return adapted;
  },
};
