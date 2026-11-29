import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import {
  findSupportedMonopolyBank,
  SUPPORTED_MONOPOLY_BANKS,
} from "./monopolyBanks";
import { MonopolyStatementSchema, type MonopolyStatement } from "./monopolySchema";

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_PROCESS_OUTPUT_BYTES = 1024 * 1024;

export class MonopolyApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = "MonopolyApiError";
  }
}

export class MonopolyBankSelectionRequiredError extends Error {
  public readonly choices = SUPPORTED_MONOPOLY_BANKS.map(({ id, name }) => ({
    id,
    name,
  }));

  constructor() {
    super("Monopoly could not identify the bank profile.");
    this.name = "MonopolyBankSelectionRequiredError";
  }
}

interface MonopolyConfig {
  binary: string;
  timeoutMs: number;
  maxBytes: number;
}

interface ExecFileError extends Error {
  code?: string | number;
  killed?: boolean;
}

function readPositiveInteger(name: string, defaultValue: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return defaultValue;

  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new MonopolyApiError(
      "INVALID_CONFIGURATION",
      `${name} must be a positive integer.`,
      500,
    );
  }
  return value;
}

export function getMonopolyConfig(): MonopolyConfig {
  const timeoutMs = readPositiveInteger("MONOPOLY_TIMEOUT_MS", DEFAULT_TIMEOUT_MS);
  if (timeoutMs > MAX_TIMEOUT_MS) {
    throw new MonopolyApiError(
      "INVALID_CONFIGURATION",
      `MONOPOLY_TIMEOUT_MS must not exceed ${MAX_TIMEOUT_MS}.`,
      500,
    );
  }

  return {
    binary: process.env.MONOPOLY_BIN?.trim() || "monopoly",
    timeoutMs,
    maxBytes: readPositiveInteger("MONOPOLY_MAX_BYTES", DEFAULT_MAX_BYTES),
  };
}

export function isMonopolyEnabled(): boolean {
  return process.env.MONOPOLY_ENABLED?.trim().toLowerCase() === "true";
}

function mapDiagnostic(diagnostic: string): MonopolyApiError | undefined {
  const normalized = diagnostic.toLowerCase();
  if (/password|encrypted pdf|decrypt/.test(normalized)) {
    return new MonopolyApiError(
      "WRONG_PASSWORD",
      "Monopoly could not unlock the PDF. Check the password and try again.",
      422,
    );
  }
  if (
    /(unsupported|unknown|not supported).{0,80}(bank|profile)|(bank|profile).{0,80}(unsupported|not supported|unknown|could not detect)/.test(
      normalized,
    )
  ) {
    return new MonopolyApiError(
      "UNSUPPORTED_BANK",
      "Monopoly does not support this bank profile. Falling back to the LLM parser.",
      422,
    );
  }
  if (
    /(safety.*check|failed.*(totals?|balance|reconcil|check)|(totals?|balance|reconcil|check).*failed)/.test(
      normalized,
    )
  ) {
    return new MonopolyApiError(
      "TOTALS_CHECK_FAILED",
      "Monopoly's statement totals check failed. Falling back to the LLM parser.",
      422,
    );
  }
  return undefined;
}

function mapExecutionError(
  error: ExecFileError,
  stdout = "",
  stderr = "",
): MonopolyApiError {
  if (error.code === "ENOENT") {
    return new MonopolyApiError(
      "BINARY_NOT_FOUND",
      "Monopoly executable was not found. Set MONOPOLY_BIN to its executable path.",
      503,
    );
  }
  if (error.killed || error.code === "ETIMEDOUT") {
    return new MonopolyApiError(
      "TIMEOUT",
      "Monopoly parsing timed out. Increase MONOPOLY_TIMEOUT_MS or try a smaller statement.",
      504,
    );
  }

  const mappedError = mapDiagnostic(`${error.message} ${stdout} ${stderr}`);
  if (mappedError) return mappedError;
  return new MonopolyApiError(
    "PARSE_FAILED",
    "Monopoly could not parse this statement. Falling back to the LLM parser.",
    422,
  );
}

function execute(
  binary: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeout: number;
  },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      args,
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeout,
        maxBuffer: MAX_PROCESS_OUTPUT_BYTES,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(mapExecutionError(error as ExecFileError, stdout, stderr));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

async function assertReachable(binary: string): Promise<void> {
  await execute(binary, ["--version"], { timeout: 5_000 });
}

export async function getMonopolyStatus(): Promise<{
  enabled: boolean;
  reachable: boolean;
}> {
  if (!isMonopolyEnabled()) {
    return { enabled: false, reachable: false };
  }

  try {
    const config = getMonopolyConfig();
    await assertReachable(config.binary);
    return { enabled: true, reachable: true };
  } catch {
    return { enabled: true, reachable: false };
  }
}

function validateBankId(bankId: string | undefined): void {
  if (
    bankId &&
    !SUPPORTED_MONOPOLY_BANKS.some((bank) => bank.id === bankId)
  ) {
    throw new MonopolyApiError(
      "INVALID_BANK",
      "Choose a supported Monopoly bank profile.",
      400,
    );
  }
}

function resolveDetectedBank(
  statement: MonopolyStatement,
  selectedBankId: string | undefined,
): void {
  const detected = statement.bank.trim().toLowerCase();
  if (detected === "generic" && !selectedBankId) {
    throw new MonopolyBankSelectionRequiredError();
  }

  if (!findSupportedMonopolyBank(detected)) {
    throw new MonopolyApiError(
      "UNSUPPORTED_BANK",
      "Monopoly does not support this bank profile. Falling back to the LLM parser.",
      422,
    );
  }
}

export async function parseWithMonopoly(
  file: File,
  password: string | undefined,
  bankId: string | undefined,
): Promise<MonopolyStatement> {
  if (!isMonopolyEnabled()) {
    throw new MonopolyApiError(
      "DISABLED",
      "Monopoly parsing is disabled.",
      404,
    );
  }

  const config = getMonopolyConfig();
  validateBankId(bankId);

  if (file.size > config.maxBytes) {
    throw new MonopolyApiError(
      "FILE_TOO_LARGE",
      `PDF exceeds the Monopoly upload limit of ${config.maxBytes} bytes.`,
      413,
    );
  }

  const contents = Buffer.from(await file.arrayBuffer());
  if (contents.subarray(0, 4).toString("ascii") !== "%PDF") {
    throw new MonopolyApiError(
      "INVALID_PDF",
      "The uploaded file is not a valid PDF.",
      400,
    );
  }

  const tempDirectory = await mkdtemp(join(tmpdir(), "finsight-monopoly-"));
  try {
    const inputPath = join(tempDirectory, "statement.pdf");
    const outputDirectory = join(tempDirectory, "output");
    await writeFile(inputPath, contents);
    await mkdir(outputDirectory);

    const args = [
      inputPath,
      "--format",
      "json",
      "--output",
      outputDirectory,
    ];
    if (bankId) args.push("--bank", bankId);

    const cliResult = await execute(config.binary, args, {
      cwd: tempDirectory,
      env: {
        ...process.env,
        PDF_PASSWORDS: JSON.stringify(password ? [password] : []),
      },
      timeout: config.timeoutMs,
    });

    const outputFiles = (await readdir(outputDirectory)).filter(
      (name) => extname(name).toLowerCase() === ".json",
    );
    if (outputFiles.length !== 1) {
      const diagnosticError = mapDiagnostic(
        `${cliResult.stdout} ${cliResult.stderr}`,
      );
      if (diagnosticError) throw diagnosticError;
      if (bankId) {
        throw new MonopolyApiError(
          "UNSUPPORTED_BANK",
          "Monopoly could not parse this bank profile. Falling back to the LLM parser.",
          422,
        );
      }
      throw new MonopolyApiError(
        "PARSE_FAILED",
        "Monopoly did not produce a JSON statement. Falling back to the LLM parser.",
        422,
      );
    }

    let rawOutput: unknown;
    try {
      rawOutput = JSON.parse(
        await readFile(join(outputDirectory, outputFiles[0]), "utf8"),
      );
    } catch {
      throw new MonopolyApiError(
        "INVALID_OUTPUT",
        "Monopoly produced invalid JSON. Falling back to the LLM parser.",
        422,
      );
    }

    const validation = MonopolyStatementSchema.safeParse(rawOutput);
    if (!validation.success) {
      throw new MonopolyApiError(
        "INVALID_OUTPUT",
        "Monopoly returned an unsupported JSON format. Falling back to the LLM parser.",
        422,
      );
    }

    resolveDetectedBank(validation.data, bankId);
    return validation.data;
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
}
