import { extractStatementBundleFromFile } from "@/lib/parsers/extractStatementBundle";
import { attachVerificationToExtractionBundle } from "@/lib/services/statementVerificationService";
import { enrichImportedTransactions } from "@/lib/services/transactionEnrichmentService";
import { reviewSessionRepository } from "@/lib/review/reviewSessionRepository";
import { applyVerificationReviewReasons } from "@/lib/review/reviewReasons";
import { debugLog } from "@/lib/utils/debug";
import { logCurrencyEvidence } from '@/lib/parsers/currencyEvidence';
import type { Currency } from "@/types";
import type { LLMProvider } from "@/lib/llm/types";
import type { StatementType } from "@/types/creditCard";
import type { ReviewSessionPayload } from "./types";
import { failuresFromParsingErrors } from '@/lib/review/extractionFailures';

export interface RunPreReviewPipelineInput {
  file: File;
  provider: LLMProvider;
  baseUrl: string;
  model?: string;
  defaultCurrency: Currency;
  password?: string;
  statementType?: StatementType;
  onProgress?: (status: string) => void;
  signal?: AbortSignal;
  /** Upload ownership can change even if an awaited operation ignores abort. */
  isCurrent?: () => boolean;
  sourceFileHash?: string;
  isDuplicateImport?: boolean;
}

export async function runPreReviewPipeline(
  input: RunPreReviewPipelineInput,
): Promise<ReviewSessionPayload> {
  const assertActive = () => {
    input.signal?.throwIfAborted();
    if (input.isCurrent && !input.isCurrent()) throw new DOMException('Import cancelled', 'AbortError');
  };
  assertActive();
  const extractedBundle = await extractStatementBundleFromFile({
    file: input.file,
    defaultCurrency: input.defaultCurrency,
    password: input.password,
    statementType: input.statementType,
    onProgress: status => { assertActive(); input.onProgress?.(status); },
    signal: input.signal,
    llmConfig: {
      provider: input.provider,
      baseUrl: input.baseUrl,
      model: input.model ?? "",
    },
  });

  assertActive();
  input.onProgress?.("Classifying transactions...");
  assertActive();
  const classified = await enrichImportedTransactions(extractedBundle.transactions, {
    provider: input.provider,
    baseUrl: input.baseUrl,
    model: input.model,
    statementType: extractedBundle.statementType || undefined,
    signal: input.signal,
  });
  assertActive();
  logCurrencyEvidence('classified transactions', classified);

  // Verify AFTER classification (D3): CC subtype reconciliation consumes subtype, so subtype
  // must exist before verification runs. Classification (above) is now the subtype authority.
  // Bank reconciliation is subtype-independent. Spread the classified transactions onto the
  // bundle so verification sees them alongside the summary.
  const verifiedBundle = attachVerificationToExtractionBundle({
    ...extractedBundle,
    transactions: classified,
  });

  // Assign review reasons (spec §6). Runs unconditionally — CSV/XLS imports carry
  // no verification report, and the report is optional. Runs after classification so
  // classification-derived reasons are already set; hard reasons are preserved.
  const reviewed = applyVerificationReviewReasons(
    verifiedBundle.transactions,
    verifiedBundle.verificationReport,
    verifiedBundle,
  );

  // Log unresolved-transfer transactions for observability. The self_transfer_unresolved
  // reason is stamped deterministically by the classification pass when subtype = self_transfer.
  const unresolvedTransferCount = reviewed.filter((t) => t.reviewReasons.includes('self_transfer_unresolved')).length;
  if (unresolvedTransferCount > 0) {
    debugLog({ file: 'lib/pipelines/preReviewPipeline.ts', method: 'runPreReviewPipeline' }, 'Suspense', `${unresolvedTransferCount} transaction(s) flagged as unresolved transfer`);
    for (const txn of reviewed) {
      if (txn.reviewReasons.includes('self_transfer_unresolved')) {
        debugLog({ file: 'lib/pipelines/preReviewPipeline.ts', method: 'runPreReviewPipeline', sensitive: true }, 'Suspense: flagged transaction', {
          description: txn.description?.substring(0, 80),
          subType: txn.transactionSubType,
          suggestedCategory: txn.category?.id,
          confidence: txn.categoryConfidence,
        });
      }
    }
  }

  const reviewSessionPayload: ReviewSessionPayload = {
    transactions: reviewed,
    currency: verifiedBundle.currency ?? input.defaultCurrency,
    format: verifiedBundle.format,
    statementType: verifiedBundle.statementType,
    fileName: verifiedBundle.fileName,
    parseDate: verifiedBundle.parseDate,
    statementSummary: verifiedBundle.statementSummary,
    verificationReport: verifiedBundle.verificationReport,
    warnings: verifiedBundle.warnings,
    sourceMetadata: {
      ...verifiedBundle.sourceMetadata,
      extractionFailures: [
        ...(verifiedBundle.sourceMetadata?.extractionFailures ?? []),
        ...failuresFromParsingErrors(verifiedBundle.parsingErrors, verifiedBundle.format),
      ],
      sourceFileHash: input.sourceFileHash,
      isDuplicateImport: input.isDuplicateImport,
    },
  };

  assertActive();
  reviewSessionRepository.save(reviewSessionPayload);
  logCurrencyEvidence('review staged', reviewSessionPayload.transactions);
  return reviewSessionPayload;
}
