import { NextResponse } from "next/server";
import {
  isMonopolyEnabled,
  MonopolyApiError,
  MonopolyBankSelectionRequiredError,
  parseWithMonopoly,
} from "@/lib/parsers/providers/monopolyRunner";

export const runtime = "nodejs";

function errorResponse(
  code: string,
  message: string,
  status: number,
  choices?: Array<{ id: string; name: string }>,
) {
  return NextResponse.json(
    { ok: false, code, message, choices },
    { status },
  );
}

export async function POST(request: Request) {
  if (!isMonopolyEnabled()) {
    return errorResponse(
      "DISABLED",
      "Monopoly parsing is disabled.",
      404,
    );
  }

  try {
    const formData = await request.formData();
    const file = formData.get("file");
    const password = formData.get("password");
    const bankId = formData.get("bankId");

    if (!(file instanceof File)) {
      return errorResponse("INVALID_FILE", "Upload a PDF file.", 400);
    }
    if (password !== null && typeof password !== "string") {
      return errorResponse("INVALID_PASSWORD", "Invalid PDF password value.", 400);
    }
    if (bankId !== null && typeof bankId !== "string") {
      return errorResponse("INVALID_BANK", "Choose a supported bank profile.", 400);
    }

    const statement = await parseWithMonopoly(
      file,
      password || undefined,
      bankId || undefined,
    );
    return NextResponse.json({ ok: true, statement });
  } catch (error) {
    if (error instanceof MonopolyBankSelectionRequiredError) {
      return errorResponse(
        "BANK_UNKNOWN",
        "Monopoly could not identify the bank. Choose a supported bank profile.",
        409,
        error.choices,
      );
    }
    if (error instanceof MonopolyApiError) {
      return errorResponse(error.code, error.message, error.status);
    }
    return errorResponse(
      "PARSE_FAILED",
      "Monopoly could not parse this statement. Falling back to the LLM parser.",
      500,
    );
  }
}
