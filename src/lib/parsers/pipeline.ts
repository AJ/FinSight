/**
 * Multi-pass statement extraction pipeline.
 *
 * Orchestrates the extraction of financial data from statements using
 * independent passes for summary, transactions, and rewards.
 */

import type { LLMRuntimeConfig } from '@/lib/llm/types';
import { isLLMError } from '@/lib/llm/types';
import { getContextWindowInfo, getBudgetContext, transactionOutputDemand } from '@/lib/llm/contextWindow';
import { EXTRACTION_SYSTEM_PROMPT } from '@/lib/llm/prompts';
import { prepareExtractionRequest } from '@/lib/llm/requestPreparation';
import { debugLog } from '@/lib/utils/debug';
import { createExtractionDiagnostics } from './extractionDiagnostics';
import type { ExtractedTransaction } from '@/types/extractedTransaction';
import { Transaction as CanonicalTransaction } from '@/models/Transaction';
import { SourceType } from '@/types';
import type { Currency, StatementFormat, Transaction } from '@/types';
import { normalizeStatementText, normalizeStatementWithLineMap } from './normalization';
import { detectStatementType, ManualTypeSelectionError } from './typeDetection';
import { buildSummaryPrompt } from './extractSummary';
import { buildTransactionsPrompt } from './extractTransactions';
import { buildRewardsPrompt } from './extractRewards';
import {
  CC_SUMMARY_SCHEMA,
  CC_REWARDS_SCHEMA,
  CC_TRANSACTIONS_SCHEMA,
  BANK_SUMMARY_SCHEMA,
  BANK_TRANSACTIONS_SCHEMA,
} from './prompts';
import type { CCSummary, BankSummary, Summary } from './extractSummary';
import type { TransactionsOutput } from './extractTransactions';
import { pickBoundaryBalances, reconcileBalances } from './balanceReconcile';
import type { StatementExtractionData } from './extractionResult';
import { mergeOutputs } from '../verification/mergeEngine';
import { runWithRetry } from './retryEngine';
import { validateCCSummary, validateBankSummary, validateTransactions, validateRewardsOutput } from '../verification/validationEngine';
import type { DateValidatedTransaction } from '../verification/validationEngine';
import { CARD_IDENTIFICATION_WARNING, type ExtractionBundle, type VerificationInputs, type ExtractionFailure } from './contracts';
import { unresolvedTransactionOmissions, type ReportedTransactionOmission } from './transactionOmissions';
import {
  CHUNK_OVERLAP_LINE_COUNT,
  createTransactionChunkPlan,
  getDroppedTransactionCount,
  mergeChunkTransactions,
  validateNumberedTransactions,
  splitTransactionChunk,
  type ChunkRunDiagnostics,
  type TransactionChunk,
  type TransactionChunkPlan,
} from './transactionChunking';
import { createSequentialRowCounter, selectSequentialRequest, sequentialRange } from './sequentialTransactionChunking';
import { numberStatementLines, formatCreditCardTransactionInput, transactionSourceReferences } from './lineNumbering';
import { geometryHeaderForChunk, verifiedEchoHeader } from './chunkHeaderInjection';
import type { StatementTableInfo } from './extraction/extractionTypes';
import { extractDateFromText, DATE_MONTH_SEP, identifyStatementDateOrder } from './dateParser';
import type { StatementDateOrderEvidence } from './dateParser';
import { logCurrencyEvidence } from './currencyEvidence';

const CONFIDENCE_THRESHOLD = 0.8;
const MAX_RETRIES = 3;

export interface PipelineResult {
  success: boolean;
  data: ExtractionBundle | null;
  warnings: string[];
  errors: string[];
}

type PipelineStatementType = 'credit_card' | 'bank';

interface ProcessOptions {
  format: StatementFormat;
  defaultCurrency: Currency;
  fileName: string;
  statementType?: PipelineStatementType;
  signal?: AbortSignal;
  llmConfig: LLMRuntimeConfig;
}

type TracedProcessOptions = ProcessOptions & { currencyTraceId: string };

function statementLines(range: { startLine: number; endLine: number }): string {
  return `Statement lines ${range.startLine + 1}–${range.endLine + 1}`;
}

// Retry instructions address the model's array. Only show the statement
// range and the reason to someone who cannot see that array in Review.
function sectionReason(error?: string): string {
  if (!error) return 'This section could not be read.';
  if (/^Transaction\[\d+\]: /.test(error)) {
    const detail = error.slice(error.indexOf(': ') + 2);
    if (detail === 'type must be "debit" or "credit"') return 'The transaction type could not be identified as a debit or credit.';
    if (detail.startsWith('sourceLine')) return 'A transaction could not be linked to a unique statement line.';
    if (detail.startsWith('date')) return 'A transaction date could not be read reliably.';
    if (detail.startsWith('description')) return 'A transaction description could not be read reliably.';
    if (detail.startsWith('amount')) return 'A transaction amount could not be read reliably.';
    return 'The model returned incomplete or invalid transaction details.';
  }
  if (error.startsWith('Output truncated:')) return 'The model stopped before returning all transactions in this section.';
  if (error.startsWith('Invalid JSON:')) return 'The model returned a response that FinSight could not read.';
  return error;
}

function buildChunkFailures(diagnostics: ChunkRunDiagnostics[]): ExtractionFailure[] {
  return diagnostics.filter(d => !d.success).map(d => ({
    location: statementLines(d), reason: sectionReason(d.errors[0]),
  }));
}

export async function processStatement(
  rawText: string,
  options: ProcessOptions,
  tables?: StatementTableInfo[],
): Promise<PipelineResult> {
  options.signal?.throwIfAborted();
  const tracedOptions: TracedProcessOptions = { ...options, currencyTraceId: crypto.randomUUID() };
  const warnings: string[] = [];
  const errors: string[] = [];

  try {
    const mapped = tables?.length ? normalizeStatementWithLineMap(rawText, tables) : null;
    const normalized = mapped?.text ?? normalizeStatementText(rawText);
    const translatedTables = translateTables(mapped?.lineMap ?? [], tables);

    const contextInfo = await getContextWindowInfo({
      provider: options.llmConfig.provider,
      baseUrl: options.llmConfig.baseUrl,
      model: options.llmConfig.model,
    }, options.signal);
    options.signal?.throwIfAborted();
    const contextWindowTokens = contextInfo.contextLength;

    let resolvedStatementType: PipelineStatementType;
    let bankName: string | null = null;
    if (options.statementType) {
      resolvedStatementType = options.statementType;
    } else {
      const typeResult = await detectStatementType(normalized, options.llmConfig, options.signal, contextWindowTokens);
      bankName = typeResult.bankName;

      const detectedType = typeResult.statementType;
      if (detectedType === 'unknown' || typeResult.confidence < CONFIDENCE_THRESHOLD) {
        throw new ManualTypeSelectionError(
          typeResult.reason ||
            `Statement type could not be determined (confidence ${typeResult.confidence}). Please select the statement type.`,
        );
      }

      resolvedStatementType = detectedType;
    }

    return (resolvedStatementType === 'credit_card'
      ? await processCreditCard(normalized, bankName || null, tracedOptions, contextWindowTokens, translatedTables)
      : await processBank(normalized, bankName || null, tracedOptions, contextWindowTokens, translatedTables));
  } catch (e: unknown) {
    if (options.signal?.aborted || (isLLMError(e) && e.kind === 'cancelled')
      || (e !== null && typeof e === 'object' && 'name' in e && e.name === 'AbortError')) throw e;
    // Manual type selection is a recoverable outcome, not a pipeline failure —
    // propagate it unwrapped so the upload UI can re-prompt for the type.
    if (e instanceof ManualTypeSelectionError) throw e;
    errors.push(`Pipeline failed: ${e instanceof Error ? e.message : 'Unknown error'}`);
    return {
      success: false,
      data: null,
      warnings,
      errors,
    };
  }
}

async function processCreditCard(
  normalizedText: string,
  bankName: string | null,
  options: TracedProcessOptions,
  contextWindowTokens?: number,
  tables: StatementTableInfo[] = [],
): Promise<PipelineResult> {
  const warnings: string[] = [];
  const errors: string[] = [];

  const summaryPrompt = buildSummaryPrompt(normalizedText, 'credit_card', bankName);
  const summaryResult = await runWithRetry(
    summaryPrompt,
    normalizedText,
    validateCCSummary,
    {
      maxRetries: MAX_RETRIES,
      stage: 'cc_summary',
      diagnosticRunId: options.currencyTraceId,
      contextWindowTokens,
      responseSchema: CC_SUMMARY_SCHEMA,
      schemaName: 'cc_summary',
      finalValidationFallback: parsed => {
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !('cardLastFour' in parsed)) return;
        // Never guess digits from a malformed identifier. All other fields must pass unchanged.
        return { data: { ...parsed, cardLastFour: null }, warning: CARD_IDENTIFICATION_WARNING };
      },
      signal: options.signal,
      llmConfig: options.llmConfig,
      onValidationFailure: (parsed) => {
        const s = parsed as CCSummary;
        debugLog({ file: 'lib/parsers/pipeline.ts', method: 'onValidationFailure', sensitive: true }, 'cc_summary: validation response', {
          statementDate: s?.statementDate,
          paymentDueDate: s?.paymentDueDate,
          totalDue: s?.totalDue,
          previousBalance: s?.previousBalance,
          purchasesAndCharges: s?.purchasesAndCharges,
          paymentsReceived: s?.paymentsReceived,
        });
      },
    },
  );

  if (!summaryResult.success) {
    // A valid summary may omit balances. A failed summary request still
    // stops the import until transaction-only recovery is supported.
    errors.push(`Summary extraction failed: ${summaryResult.errors.join(', ')}`);
    // A failed retry can contain an earlier parsed reply. Never merge it into the import.
    return { success: false, data: null, errors, warnings };
  }

  const transactionsResult = await runTransactionExtraction(
    normalizedText,
    'credit_card',
    bankName,
    options.llmConfig,
    options.signal,
    contextWindowTokens,
    tables,
    options.currencyTraceId,
    options.format === 'pdf',
  );
  warnings.push(...transactionsResult.warnings);

  if (!transactionsResult.success) {
    errors.push(`Transaction extraction failed: ${transactionsResult.errors.join(', ')}`);
    return { success: false, data: null, errors, warnings };
  }
  if (transactionsResult.errors.length > 0) {
    warnings.push(`Partial extraction: ${transactionsResult.errors.join(', ')}`);
  }

  const rewardsPrompt = buildRewardsPrompt(normalizedText);
  const rewardsResult = rewardsPrompt
    ? await runWithRetry(
        rewardsPrompt,
        normalizedText,
        validateRewardsOutput,
        {
          maxRetries: MAX_RETRIES,
          stage: 'cc_rewards',
          diagnosticRunId: options.currencyTraceId,
          contextWindowTokens,
          responseSchema: CC_REWARDS_SCHEMA,
          schemaName: 'cc_rewards',
          signal: options.signal,
          llmConfig: options.llmConfig,
        },
      )
    : { success: true, data: null, errors: [], warnings: [], attempts: 0 };

  if (!rewardsResult.success) {
    // Rewards are non-essential — a failure (overflow or validation) stays a soft
    // warning and the import continues with null rewards (spec §9).
    warnings.push(`Rewards extraction had issues: ${rewardsResult.errors.join(', ')}`);
  }

  const merged = mergeOutputs(
    'credit_card',
    summaryResult.data,
    transactionsResult.data,
    rewardsResult.success ? rewardsResult.data : null,
    [...warnings, ...summaryResult.warnings.filter(warning => warning === CARD_IDENTIFICATION_WARNING)],
    transactionsResult.failedChunks,
  );

  const data = buildExtractionBundle({
    dateOrderEvidence: transactionsResult.dateOrderEvidence,
    extractionFailures: transactionsResult.extractionFailures,
    currencyTraceId: options.currencyTraceId,
    rawText: normalizedText,
    statementType: 'credit_card',
    extracted: merged,
    defaultCurrency: options.defaultCurrency,
    format: options.format,
    fileName: options.fileName,
  });

  return {
    success: errors.length === 0,
    data,
    warnings: [...warnings, ...data.warnings],
    errors,
  };
}

async function processBank(
  normalizedText: string,
  bankName: string | null,
  options: TracedProcessOptions,
  contextWindowTokens?: number,
  tables: StatementTableInfo[] = [],
): Promise<PipelineResult> {
  const warnings: string[] = [];
  const errors: string[] = [];

  const summaryPrompt = buildSummaryPrompt(normalizedText, 'bank', bankName);
  const summaryResult = await runWithRetry(
    summaryPrompt,
    normalizedText,
    validateBankSummary,
    {
      maxRetries: MAX_RETRIES,
      stage: 'bank_summary',
      diagnosticRunId: options.currencyTraceId,
      contextWindowTokens,
      responseSchema: BANK_SUMMARY_SCHEMA,
      schemaName: 'bank_summary',
      signal: options.signal,
      llmConfig: options.llmConfig,
      onValidationFailure: (parsed) => {
        const s = parsed as BankSummary;
        debugLog({ file: 'lib/parsers/pipeline.ts', method: 'onValidationFailure', sensitive: true }, 'bank_summary: validation response', {
          statementDate: s?.statementDate,
          openingBalance: s?.openingBalance,
          closingBalance: s?.closingBalance,
        });
      },
    },
  );

  if (!summaryResult.success) {
    // Without a valid summary response the import cannot proceed to Review.
    errors.push(`Summary extraction failed: ${summaryResult.errors.join(', ')}`);
    return { success: false, data: null, errors, warnings };
  }

  const transactionsResult = await runTransactionExtraction(
    normalizedText,
    'bank',
    bankName,
    options.llmConfig,
    options.signal,
    contextWindowTokens,
    tables,
    options.currencyTraceId,
    options.format === 'pdf',
  );
  warnings.push(...transactionsResult.warnings);

  if (!transactionsResult.success) {
    errors.push(`Transaction extraction failed: ${transactionsResult.errors.join(', ')}`);
    return { success: false, data: null, errors, warnings };
  }
  if (transactionsResult.errors.length > 0) {
    warnings.push(`Partial extraction: ${transactionsResult.errors.join(', ')}`);
  }

  // Reconcile opening/closing balance: the summary section's label/value grid scrambles under
  // PDF text flattening, so prefer the transaction pass's boundary-row values when they
  // reconcile (opening + credits - debits ≈ closing); otherwise keep the labelled summary.
  // Never create statement endpoints from ordinary running balances: row order and
  // complete endpoint balances are not guaranteed by extraction.
  // Overwriting the summary values here means the bundle, verificationInputs, and the recon
  // engine all see the corrected balance with no further changes.
  const txnData = transactionsResult.data;
  const txnTxns = txnData?.transactions ?? [];
  const totalDebits = txnTxns.filter((t) => t.type === 'debit').reduce((s, t) => s + Math.abs(t.amount), 0);
  const totalCredits = txnTxns.filter((t) => t.type === 'credit').reduce((s, t) => s + Math.abs(t.amount), 0);
  const summaryData = summaryResult.data as BankSummary | null;
  const reconciled = reconcileBalances({
    summaryOpening: summaryData?.openingBalance ?? null,
    summaryClosing: summaryData?.closingBalance ?? null,
    txnOpening: txnData?.openingBalance ?? null,
    txnClosing: txnData?.closingBalance ?? null,
    totalDebits,
    totalCredits,
  });
  debugLog({ file: 'lib/parsers/pipeline.ts', method: 'processBank', sensitive: true }, 'bank_summary: balance reconcile', {
    summary: { opening: summaryData?.openingBalance ?? null, closing: summaryData?.closingBalance ?? null },
    transactions: { opening: txnData?.openingBalance ?? null, closing: txnData?.closingBalance ?? null },
    chosen: { opening: reconciled.openingBalance, closing: reconciled.closingBalance },
    sources: { opening: reconciled.openingSource, closing: reconciled.closingSource },
    warning: reconciled.warning ?? null,
  });
  if (summaryData) {
    // Keep unknown checked anchors unknown; only replace them with recovered,
    // labelled evidence. A legitimate zero is a known value and is retained.
    if (reconciled.openingBalance !== null) summaryData.openingBalance = reconciled.openingBalance;
    if (reconciled.closingBalance !== null) summaryData.closingBalance = reconciled.closingBalance;
  }
  if (reconciled.warning) warnings.push(reconciled.warning);

  const merged = mergeOutputs(
    'bank',
    summaryResult.data,
    transactionsResult.data,
    null,
    warnings,
    transactionsResult.failedChunks,
  );

  const data = buildExtractionBundle({
    dateOrderEvidence: transactionsResult.dateOrderEvidence,
    extractionFailures: transactionsResult.extractionFailures,
    currencyTraceId: options.currencyTraceId,
    rawText: normalizedText,
    statementType: 'bank',
    extracted: merged,
    defaultCurrency: options.defaultCurrency,
    format: options.format,
    fileName: options.fileName,
  });

  return {
    success: errors.length === 0,
    data,
    warnings: [...warnings, ...data.warnings],
    errors,
  };
}

async function runTransactionExtraction(
  normalizedText: string,
  statementType: 'credit_card' | 'bank',
  bankName: string | null,
  llmConfig: LLMRuntimeConfig,
  signal?: AbortSignal,
  contextWindowTokens?: number,
  tables: StatementTableInfo[] = [],
  currencyTraceId?: string,
  isPdf = false,
) {
  const startedAt = performance.now();
  const useSequential = isPdf && !!contextWindowTokens;
  const stage = statementType === 'credit_card' ? 'cc_transactions' : 'bank_transactions';
  const responseSchema = statementType === 'credit_card' ? CC_TRANSACTIONS_SCHEMA : BANK_TRANSACTIONS_SCHEMA;
  const schemaName = stage;

  // Inspect the full source once; every request and its budget retain the same evidence.
  const dateOrderEvidence = identifyStatementDateOrder(normalizedText);

  // Fixed prompt prefix the overflow guard sees minus the variable raw text: the system prompt
  // plus the transactions template with its {RAW_TEXT} placeholder removed ({BANK_CONTEXT}
  // resolved to the real bank name). Lets the chunker size each chunk to the guard's own budget.
  const overheadText = contextWindowTokens
    ? `${EXTRACTION_SYSTEM_PROMPT}\n\n${buildTransactionsPrompt('', statementType, bankName, dateOrderEvidence)}`
    : undefined;
  // Row identity (spec §2): number a LOCAL copy — only this pass ever sees
  // numbered text. Type detection, summary, rewards, and verification all
  // receive the original string.
  const numberedText = statementType === 'credit_card'
    ? formatCreditCardTransactionInput(normalizedText, tables)
    : numberStatementLines(normalizedText);
  const numberedLines = numberedText.split('\n');
  const sourceLines = normalizedText.split('\n');
  const headerIndexes = tables.map(table => table.headerLineIndex);
  const countCandidateRows = useSequential ? createSequentialRowCounter(sourceLines, tables) : null;
  debugLog({ file: 'lib/parsers/pipeline.ts', method: 'runTransactionExtraction' }, `${stage}: chunk planner`, {
    variant: useSequential ? 'sequential' : 'baseline',
    fallback: isPdf && !useSequential ? 'unknown context capacity' : undefined,
    contextWindowTokens,
  });

  // A transaction row emits output; supporting prose normally does not. Prefer
  // the exact rows from the geometry detector, then use date-bearing lines when
  // geometry could not identify a table. An unknown count deliberately retains
  // the chunker's conservative per-line budget.
  const tableRowCount = tables.reduce((count, table) => count + table.dataRowLineIndexes.length, 0);
  const anchorRowCount = numberedLines.filter(
    line => extractDateFromText(line) !== null || DATE_MONTH_SEP.test(line),
  ).length;
  const transactionRowCount = tableRowCount > 0 ? tableRowCount : anchorRowCount > 0 ? anchorRowCount : undefined;
  const geometryRowIndexes = tables.flatMap(table => table.dataRowLineIndexes);
  const countBaselineRows = (start: number, end: number) => {
    if (tableRowCount > 0) return geometryRowIndexes.filter(index => index >= start && index <= end).length;
    const datedRows = sourceLines.slice(start, end + 1)
      .filter(line => extractDateFromText(line) !== null || DATE_MONTH_SEP.test(line)).length;
    return datedRows || (transactionRowCount === undefined ? end - start + 1 : 0);
  };
  // Reuse the first verified echoed header only when the range lacks its own
  // copy and geometry has no header to supply.
  let echoHeader: string | null = null;
  const prepareRange = (text: string, start: number, end: number,
    context = getBudgetContext(llmConfig, stage, 0, undefined, currencyTraceId)) => {
    const header = geometryHeaderForChunk({ startLine: start, endLine: end }, tables, numberedLines, echoHeader);
    const body = header !== null ? `${header}\n${text}` : text;
    const records = countCandidateRows ? countCandidateRows(start, end) : countBaselineRows(start, end);
    const output = transactionOutputDemand(body, records);
    const prepared = prepareExtractionRequest({
      context, contextLimit: contextWindowTokens, systemPrompt: EXTRACTION_SYSTEM_PROMPT,
      prompt: buildTransactionsPrompt(body, statementType, bankName, dateOrderEvidence), output,
    });
    return { header, text: body, output, ...prepared };
  };
  const chunkPlan: TransactionChunkPlan = useSequential ? {
    chunkingUsed: true,
    chunkTriggerReason: 'sequential_budget',
    normalizedTextLength: numberedText.length,
    normalizedLineCount: numberedLines.length,
    contextWindowTokens,
    chunks: [sequentialRange(numberedLines, 0, numberedLines.length - 1, 0)],
  } : createTransactionChunkPlan(
    numberedText,
    contextWindowTokens,
    overheadText,
    transactionRowCount,
    (text, start, end) => prepareRange(text, start, end).budget,
  );
  if (chunkPlan.overlapBudgetInsufficient) {
    const reason = 'The model context window is too small to extract this statement with five shared source lines. Try a larger context window.';
    return { failedChunks: undefined, success: false, data: null, errors: [reason], warnings: [], attempts: 0, dateOrderEvidence,
      extractionFailures: [{ location: 'Transaction extraction', reason }] };
  }

  // Full input dump for local-capture diagnostics (privacy: copy from the
  // browser console into a LOCAL file only). Emitted in slices: the user's
  // browser silently dropped the single full-statement entry while smaller
  // entries rendered fine, and the earlier partial capture was cut at ~7KB
  // the same way. ~60 lines per part keeps each entry chunk-dump-sized,
  // which demonstrably survives.
  {
    const dumpLines = numberedText.split('\n');
    const PART_SIZE = 60;
    const parts = Math.max(1, Math.ceil(dumpLines.length / PART_SIZE));
    for (let p = 0; p < parts; p++) {
      const slice = dumpLines.slice(p * PART_SIZE, (p + 1) * PART_SIZE).join('\n');
      debugLog({ file: 'lib/parsers/pipeline.ts', method: 'runTransactionExtraction', sensitive: true }, `${stage}: transactions input dump part ${p + 1} of ${parts}`, {
        chunkingUsed: chunkPlan.chunkingUsed,
        totalChunks: chunkPlan.chunks.length,
        text: slice,
      });
    }
  }

  let plan = chunkPlan;
  const validateRequest = (chunk: TransactionChunk) => {
    const eligible = transactionSourceReferences(sourceLines, chunk.startLine, chunk.endLine, headerIndexes);
    return (raw: unknown) => {
      const validated = validateTransactions(raw);
      if (!validated.valid || !validated.data) return validated;
      const errors = validateNumberedTransactions(validated.data.transactions, eligible, validated.responseIndexes);
      return { ...validated, valid: errors.length === 0, errors, data: errors.length ? null : validated.data };
    };
  };
  const reportedOmissions: ReportedTransactionOmission[] = [];
  const fallbackWarnings: string[] = [];
  let totalAttempts = 0;
  let extractionCalls = 0;
  let initialRanges = 0;
  let recoveryRanges = 0;
  let splitCount = 0;
  let preflightRejections = 0;
  const workDiagnostics = createExtractionDiagnostics(stage, currencyTraceId);
  const baselineRecoveryRanges = new WeakSet<TransactionChunk>();
  const truncatedRanges: Array<{ start: number; end: number }> = [];
  if (!plan.chunkingUsed) {
    initialRanges++;
    const prepared = prepareRange(numberedText, 0, numberedLines.length - 1);
    const singleShot = await runWithRetry(
      prepared.prompt,
      prepared.text,
      validateRequest(plan.chunks[0]),
      {
        currencyTrace: workDiagnostics.identify(plan.chunks[0]),
        maxRetries: MAX_RETRIES,
        stage,
        contextWindowTokens,
        responseSchema,
        schemaName,
        signal,
        llmConfig,
        outputDemand: prepared.output,
      },
    );
    // Only enqueue recovery when it changes the input. At the split limit
    // the original request has already failed and must not be sent again.
    const halves = !singleShot.success && (singleShot.outputTruncated || singleShot.needsSmallerRequest)
      ? splitTransactionChunk(plan.chunks[0]) : null;
    if (!halves) {
      debugLog({ file: 'lib/parsers/pipeline.ts', method: 'runTransactionExtraction' }, `${stage}: extraction comparison`, {
        runId: currencyTraceId,
        variant: 'baseline', elapsedMilliseconds: Math.round(performance.now() - startedAt),
        initialRanges: 1, recoveryRanges: 0, generationAttempts: singleShot.attempts,
      });
      return { success: singleShot.success, errors: singleShot.errors, warnings: singleShot.warnings,
        failedChunks: undefined, data: singleShot.success ? singleShot.data : null, dateOrderEvidence,
        extractionFailures: [
          ...unresolvedTransactionOmissions(singleShot.reportedOmissions ?? [], singleShot.success ? singleShot.data?.transactions ?? [] : [], numberedText, dateOrderEvidence),
          ...(!singleShot.success ? [{ location: 'Transaction extraction', reason: sectionReason(singleShot.errors[0]) }] : []),
        ] };
    }
    reportedOmissions.push(...(singleShot.reportedOmissions ?? []));
    fallbackWarnings.push(...singleShot.warnings);
    totalAttempts += singleShot.attempts;
    if (singleShot.contextOverflow || singleShot.needsSmallerRequest) preflightRejections++;
    if (singleShot.attempts > 0) extractionCalls++;
    truncatedRanges.push({ start: plan.chunks[0].startLine, end: plan.chunks[0].endLine });
    debugLog({ file: 'lib/parsers/pipeline.ts', method: 'runTransactionExtraction' }, stage, singleShot.outputTruncated
      ? 'Single-shot extraction truncated at the output cap — falling back to chunked extraction'
      : 'Single-shot output requirement exceeds available room — falling back to chunked extraction');
    for (const half of halves) workDiagnostics.derive(half, [plan.chunks[0]],
      singleShot.outputTruncated ? 'output-truncation-split' : 'preflight-budget-split');
    splitCount++;
    plan = { ...plan, chunkingUsed: true, chunks: halves };
    for (const half of halves) baselineRecoveryRanges.add(half);
  }

  debugLog({ file: 'lib/parsers/pipeline.ts', method: 'runTransactionExtraction' }, stage, 'Adaptive chunking enabled', {
    reason: plan.chunkTriggerReason,
    normalizedTextLength: plan.normalizedTextLength,
    normalizedLineCount: plan.normalizedLineCount,
    contextWindowTokens: plan.contextWindowTokens,
    totalChunks: plan.chunks.length,
  });

  const diagnostics: ChunkRunDiagnostics[] = [];
  const allTransactions: ExtractedTransaction[] = [];
  const transactionWarnings: string[] = [...fallbackWarnings];
  const transactionErrors: string[] = [];
  // Per-chunk outputs (for assembling opening/closing balance: first chunk owns opening, last
  // owns closing). Null entries for failed chunks.
  const chunkOutputs: Array<TransactionsOutput | null> = [];
  let successfulChunks = 0;
  let contextOverflow = false;

  // Detect-and-shrink work queue: a chunk whose output truncated (the model hit
  // its output-token cap) is split in half and both halves re-extracted. Below
  // the floor the failure is recorded loudly — never a silent partial import.
  const work: Array<TransactionChunk & { recoveryTarget?: number }> = [...plan.chunks];
  let preferredOutputLimit = Infinity;
  let smallestFittingRanges = 0;
  let minimumProgressRanges = 0;
  for (let w = 0; w < work.length; w++) {
    signal?.throwIfAborted();
    let chunk = work[w];
    // After ordinary responses update measurements, combine pending sections only
    // when the common calculator admits their complete request. Never recreate a
    // source range whose generation was already cut off during this import.
    while (!useSequential && contextWindowTokens && w + 1 < work.length) {
      const next = work[w + 1];
      const end = Math.max(chunk.endLine, next.endLine);
      if (truncatedRanges.some(range => chunk.startLine <= range.start && end >= range.end)) break;
      const text = numberedLines.slice(chunk.startLine, end + 1).join('\n');
      if (prepareRange(text, chunk.startLine, end).budget.status !== 'fits') break;
      const previous = chunk;
      chunk = { ...chunk, endLine: end, lineCount: end - chunk.startLine + 1, text, isLast: next.isLast };
      workDiagnostics.derive(chunk, [previous, next], 'pending ranges combined');
      work.splice(w, 2, chunk);
    }
    // Header injection (spec §3), one mechanism for both sources: geometry
    // header when the table was detected and this chunk covers its rows; else
    // the first verified echo. The header keeps its own line number, so the
    // model sees a repeat of an earlier line, not a new row.
    const candidateContext = useSequential ? getBudgetContext(llmConfig, stage, 0, undefined, currencyTraceId) : undefined;
    const prepareCandidate = (range: TransactionChunk) => prepareRange(range.text, range.startLine, range.endLine, candidateContext);
    const selected = useSequential ? selectSequentialRequest(numberedLines, chunk, prepareCandidate,
      Math.min(preferredOutputLimit, chunk.recoveryTarget ?? Infinity)) : null;
    if (useSequential && !selected) {
      preflightRejections++;
      debugLog({ file: 'lib/parsers/pipeline.ts', method: 'runTransactionExtraction' }, `${stage}: planning rejected`, { ...workDiagnostics.identify(chunk), generationSent: false });
      const error = 'No transaction request fits the model budget while preserving source overlap and progress.';
      diagnostics.push({ ...workDiagnostics.identify(chunk), chunkIndex: diagnostics.length, startLine: chunk.startLine, endLine: chunk.endLine, lineCount: chunk.lineCount,
        retriesAttempted: 0, success: false, extractedTransactionCount: 0, droppedTransactionCount: 0,
        warnings: [], errors: [error] });
      transactionErrors.push(error);
      chunkOutputs.push(null);
      continue;
    }
    if (selected) {
      if (selected.selection === 'smallest-fitting') smallestFittingRanges++;
      if (selected.selection === 'minimum-progress') minimumProgressRanges++;
      if (selected.range.endLine < chunk.endLine) {
        const remainder = {
          ...sequentialRange(numberedLines, selected.range.endLine + 1 - CHUNK_OVERLAP_LINE_COUNT, chunk.endLine, w + 1),
          recoveryTarget: chunk.recoveryTarget,
        };
        workDiagnostics.derive(remainder, [chunk], 'planned remainder');
        work.splice(w + 1, 0, remainder);
      }
      const pending = chunk;
      chunk = { ...selected.range, index: diagnostics.length, recoveryTarget: chunk.recoveryTarget };
      const selectedTrace = workDiagnostics.derive(chunk, [pending], 'selected request range');
      debugLog({ file: 'lib/parsers/pipeline.ts', method: 'runTransactionExtraction' }, `${stage}: sequential range`, {
        ...selectedTrace,
        selection: selected.selection,
        estimatedRecords: selected.request.output.kind === 'records' ? selected.request.output.records : undefined,
        recovery: chunk.recoveryTarget !== undefined, ...selected.request.budget,
      });
    }
    const prepared = selected?.request ?? prepareRange(chunk.text, chunk.startLine, chunk.endLine);
    const trace = workDiagnostics.identify(chunk);
    const { header, text: chunkText } = prepared;
    const rangeLabel = statementLines(chunk);

    if (chunk.recoveryTarget === undefined && !baselineRecoveryRanges.has(chunk)) initialRanges++;
    else recoveryRanges++;
    const chunkResult = await runWithRetry(
      prepared.prompt,
      chunkText,
      validateRequest(chunk),
      {
        currencyTrace: trace,
        maxRetries: MAX_RETRIES,
        stage,
        contextWindowTokens,
        responseSchema,
        schemaName,
        signal,
        llmConfig,
        outputDemand: prepared.output,
      },
    );

    totalAttempts += chunkResult.attempts;
    if (chunkResult.contextOverflow || chunkResult.needsSmallerRequest) preflightRejections++;
    if (chunkResult.attempts > 0) extractionCalls++;
    reportedOmissions.push(...(chunkResult.reportedOmissions ?? []));

    // Truncated output: split this chunk in half and re-extract both halves.
    // The failed attempt is not recorded as a chunk failure — the halves carry
    // the content. At/below the floor, fall through to the loud failure path.
    if (!chunkResult.success && (chunkResult.outputTruncated || chunkResult.needsSmallerRequest)) {
      truncatedRanges.push({ start: chunk.startLine, end: chunk.endLine });
      const halves = splitTransactionChunk(chunk);
      if (halves) {
        splitCount++;
        const failedReserve = selected?.request.budget.outputReserve;
        if (chunkResult.outputTruncated && failedReserve !== undefined) {
          preferredOutputLimit = Math.min(preferredOutputLimit, failedReserve - 1);
        }
        const recoveryTarget = failedReserve === undefined ? Infinity : Math.floor(failedReserve / 2);
        const children = halves.map(half => ({ ...half, recoveryTarget }));
        const childTraces = children.map(child => workDiagnostics.derive(child, [chunk],
          chunkResult.outputTruncated ? 'output-truncation-split' : 'preflight-budget-split'));
        work.splice(w + 1, 0, ...children);
        debugLog({ file: 'lib/parsers/pipeline.ts', method: 'runTransactionExtraction' }, `${stage}: work split`, { ...trace, reason: chunkResult.outputTruncated ? 'output truncated' : 'answer budget insufficient',
          generationAttempts: chunkResult.attempts, children: childTraces });
        continue;
      }
    }

    // Capture the first verified echo header (spec §3). A garbled echo is
    // logged and ignored — no injection, current behavior. When both sources
    // exist, geometry wins and a disagreement is logged for observability.
    if (echoHeader === null && chunkResult.success) {
      const echoed = chunkResult.data?.tableHeader ?? null;
      const verified = verifiedEchoHeader(echoed, chunk.text);
      const echoedLine = verified ? Number.parseInt(verified, 10) : undefined;
      const isPosting = echoedLine !== undefined && (geometryRowIndexes.includes(echoedLine - 1)
        || chunkResult.data?.transactions.some(row => row.sourceLine === echoedLine));
      echoHeader = isPosting ? null : verified;
      if (echoed !== null && echoHeader === null) {
        debugLog({ file: 'lib/parsers/pipeline.ts', method: 'runTransactionExtraction', sensitive: true }, `${stage}: echoed tableHeader rejected`, { echoed });
      }
      if (echoHeader !== null && header !== null && echoHeader.trim() !== header.trim()) {
        debugLog({ file: 'lib/parsers/pipeline.ts', method: 'runTransactionExtraction', sensitive: true }, `${stage}: geometry/header disagreement`, { geometry: header, echoed: echoHeader });
      }
    }

    const extractedTransactions = chunkResult.success ? chunkResult.data?.transactions ?? [] : [];
    const droppedTransactionCount = getDroppedTransactionCount(chunkResult.debugInfo);
    chunkOutputs.push(chunkResult.success ? chunkResult.data ?? null : null);

    diagnostics.push({
      ...trace,
      chunkIndex: diagnostics.length,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      lineCount: chunk.lineCount,
      retriesAttempted: chunkResult.attempts,
      success: chunkResult.success,
      extractedTransactionCount: extractedTransactions.length,
      droppedTransactionCount,
      warnings: chunkResult.warnings,
      errors: chunkResult.errors,
    });

    allTransactions.push(...extractedTransactions);

    if (chunkResult.success) {
      successfulChunks++;
    } else {
      transactionErrors.push(`${rangeLabel} failed: ${chunkResult.errors.join(', ')}`);
    }

    if (chunkResult.warnings.length > 0) {
      transactionWarnings.push(`${rangeLabel}: ${chunkResult.warnings.join(', ')}`);
    }

    // Overflow propagates: every later chunk is at least as big, so it would overflow
    // too. Record it and stop — the caller treats transaction overflow as a hard failure.
    if (chunkResult.contextOverflow) {
      contextOverflow = true;
      transactionErrors.push(`${rangeLabel} overflowed the context window`);
      break;
    }
  }

  const mergedTransactions = mergeChunkTransactions(allTransactions, currencyTraceId);
  const mergedValidation = validateTransactions({ transactions: mergedTransactions.transactions });

  // Assemble opening/closing balance from chunk boundary rows (first chunk's opening, last
  // chunk's closing). The re-validation above was passed only { transactions }, so its balance
  // fields are null — override them with the chunk-assembled values.
  const boundary = pickBoundaryBalances(chunkOutputs);
  const dataWithBalances = mergedValidation.data
    ? { ...mergedValidation.data, openingBalance: boundary.openingBalance, closingBalance: boundary.closingBalance }
    : mergedValidation.data;

  debugLog({ file: 'lib/parsers/pipeline.ts', method: 'runTransactionExtraction' }, 'Chunked extraction summary', {
    stage,
    runId: currencyTraceId,
    chunkingUsed: true,
    chunkTriggerReason: plan.chunkTriggerReason,
    normalizedTextLength: plan.normalizedTextLength,
    normalizedLineCount: plan.normalizedLineCount,
    initiallyPlannedRanges: chunkPlan.chunks.length,
    workItemsWithGeneration: extractionCalls,
    generationAttempts: totalAttempts,
    retryAttempts: Math.max(0, totalAttempts - extractionCalls),
    preflightRejections,
    recoverySplits: splitCount,
    terminalRanges: diagnostics.length,
    successfulTerminalRanges: successfulChunks,
    attemptCounting: 'generation-client invocations; transport-level retries are not included',
    extractedBeforeDedupe: allTransactions.length,
    extractedAfterDedupe: mergedTransactions.transactions.length,
    duplicatesRemoved: mergedTransactions.duplicatesRemoved,
    diagnostics: diagnostics.map(({ startLine, endLine, retriesAttempted, errors, warnings, success, extractedTransactionCount, droppedTransactionCount, ...details }) => ({
      workId: 'workId' in details ? details.workId : undefined,
      success, extractedTransactionCount, droppedTransactionCount,
      errorCount: errors.length, warningCount: warnings.length,
      sourceStartLine: startLine + 1, sourceEndLine: endLine + 1,
      generationAttempts: retriesAttempted, retryAttempts: Math.max(0, retriesAttempted - 1),
    })),
  });
  debugLog({ file: 'lib/parsers/pipeline.ts', method: 'runTransactionExtraction' }, `${stage}: extraction comparison`, {
    runId: currencyTraceId,
    variant: useSequential ? 'sequential' : 'baseline',
    smallestFittingRanges, minimumProgressRanges,
    elapsedMilliseconds: Math.round(performance.now() - startedAt),
    initialRanges, recoveryRanges, splitCount, generationAttempts: totalAttempts,
  });

  if (transactionErrors.length > 0) {
    debugLog({ file: 'lib/parsers/pipeline.ts', method: 'runTransactionExtraction', sensitive: true }, `${stage}: failed chunk errors`, transactionErrors);
  }

  const hasUsableData = mergedValidation.data !== null && mergedValidation.data.transactions.length > 0;
  const mergedWarnings = [...transactionWarnings, ...mergedValidation.warnings];
  const mergedErrors = [...transactionErrors, ...mergedValidation.errors];

  if (hasUsableData) {
    // Chunk failures become warnings (partial data is usable) but are NOT
    // silently discarded — they remain in warnings for downstream inspection.
    mergedWarnings.push(...transactionErrors);
    mergedWarnings.push(...mergedValidation.errors);
  }

  const sectionFailures = buildChunkFailures(diagnostics);
  return {
    failedChunks: sectionFailures.length ? sectionFailures.map(failure => failure.location) : undefined,
    success: !contextOverflow && (hasUsableData || mergedErrors.length === 0),
    dateOrderEvidence,
    data: dataWithBalances,
    errors: mergedErrors,
    warnings: mergedWarnings,
    attempts: totalAttempts,
    extractionFailures: [
      ...unresolvedTransactionOmissions(reportedOmissions, mergedValidation.valid ? mergedValidation.data?.transactions ?? [] : [], numberedText, dateOrderEvidence),
      ...sectionFailures,
    ],
    contextOverflow,
  };
}

function toCanonicalTransactions(
  datedTransactions: readonly DateValidatedTransaction[],
  defaultCurrency: Currency,
  sourceType: SourceType,
): Transaction[] {
  return datedTransactions.map(({ transaction, date }) =>
    CanonicalTransaction.fromExtracted(transaction, defaultCurrency, sourceType, date),
  );
}

function buildVerificationInputs(
  rawText: string,
  statementType: 'bank' | 'credit_card',
  transactions: Transaction[],
  currency: Currency,
  summary: Summary | null,
): VerificationInputs | undefined {
  if (statementType === 'bank' && summary && 'openingBalance' in summary) {
    const bankSummary = summary as BankSummary;
    return {
      kind: 'bank',
      rawText,
      transactions,
      meta: {
        openingBalance: bankSummary.openingBalance ?? undefined,
        closingBalance: bankSummary.closingBalance ?? undefined,
        currency: currency.code,
      },
      summary: bankSummary,
    };
  }

  if (statementType === 'credit_card' && summary && 'totalDue' in summary) {
    const ccSummary = summary as CCSummary;
    return {
      kind: 'credit_card',
      rawText,
      transactions,
      meta: {
        previousBalance: ccSummary.previousBalance ?? undefined,
        totalDue: ccSummary.totalDue ?? undefined,
        paymentsReceived: ccSummary.paymentsReceived ?? undefined,
        purchasesAndCharges: ccSummary.purchasesAndCharges ?? undefined,
        interestCharged: ccSummary.interestCharged ?? undefined,
        lateFee: ccSummary.lateFee ?? undefined,
        otherCharges: ccSummary.otherCharges ?? undefined,
        financeCharges: ccSummary.financeCharges ?? undefined,
        cashbackEarned: ccSummary.cashbackEarned ?? undefined,
        currency: currency.code,
      },
      summary: ccSummary,
    };
  }

  return undefined;
}

function buildExtractionBundle(input: {
  dateOrderEvidence?: StatementDateOrderEvidence;
  extractionFailures?: ExtractionFailure[];
  currencyTraceId: string;
  rawText: string;
  statementType: 'bank' | 'credit_card';
  extracted: StatementExtractionData;
  defaultCurrency: Currency;
  format: StatementFormat;
  fileName: string;
}): ExtractionBundle {

  if (input.statementType === 'bank') {
    debugLog({ file: 'lib/parsers/pipeline.ts', method: 'buildExtractionBundle', sensitive: true }, '[pipeline] bank summary (normalized)', {
      openingBalance: (input.extracted.summary as BankSummary)?.openingBalance,
      closingBalance: (input.extracted.summary as BankSummary)?.closingBalance,
      accountNumber: (input.extracted.summary as BankSummary)?.accountNumber,
      bankName: (input.extracted.summary as BankSummary)?.bankName,
    });
  }
  logCurrencyEvidence('merged extraction', input.extracted.transactions, { runId: input.currencyTraceId });
  const validationResult = validateTransactions({ transactions: input.extracted.transactions });
  if (!validationResult.valid || !validationResult.data) {
    throw new Error(`Transaction validation failed: ${validationResult.errors.join(', ')}`);
  }

  const sourceType =
    input.statementType === 'credit_card' ? SourceType.CreditCard : SourceType.Bank;

  const validatedTransactions = validationResult.data.transactions;
  for (const t of validatedTransactions) {
    debugLog({ file: 'lib/parsers/pipeline.ts', method: 'buildExtractionBundle', sensitive: true }, 'extraction: transaction result', {
      sourceLine: t.sourceLine,
      date: t.date,
      description: t.description,
      type: t.type,
      subType: t.transactionSubType,
      amount: t.amount,
      reasoning: t.reasoning,
    });
  }

  const canonicalTransactions = toCanonicalTransactions(
    validationResult.datedTransactions,
    input.defaultCurrency,
    sourceType,
  );
  // Merge and restored callers must not bypass the model-response contract.
  const summaryResult = input.extracted.summary == null ? null : input.statementType === 'bank'
    ? validateBankSummary(input.extracted.summary) : validateCCSummary(input.extracted.summary);
  if (summaryResult && (!summaryResult.valid || !summaryResult.data)) {
    throw new Error(`Summary validation failed: ${summaryResult.errors.join('; ')}`);
  }
  const statementSummary = summaryResult?.data ?? null;
  // Card identity is statement evidence, not something to infer per transaction.
  const cardSummary = sourceType === SourceType.CreditCard && statementSummary && 'cardIssuer' in statementSummary
    ? statementSummary : null;
  const transactions = cardSummary
    ? canonicalTransactions.map(transaction => transaction.cloneWith({
        cardIssuer: cardSummary.cardIssuer ?? undefined,
        cardLastFour: cardSummary.cardLastFour ?? undefined,
      }))
    : canonicalTransactions;
  logCurrencyEvidence('canonical transactions', transactions, { runId: input.currencyTraceId });
  const currency =
    transactions.find((transaction) => transaction.localCurrency)?.localCurrency ??
    input.defaultCurrency;

  return {
    transactions,
    currency,
    format: input.format,
    fileName: input.fileName,
    parseDate: new Date(),
    statementType: input.statementType,
    statementSummary,
    dateOrderEvidence: input.format === 'pdf'
      ? input.dateOrderEvidence ?? identifyStatementDateOrder(input.rawText)
      : undefined,
    verificationInputs: buildVerificationInputs(
      input.rawText,
      input.statementType,
      transactions,
      currency,
      statementSummary,
    ),
    warnings: [...input.extracted.meta.warnings, ...validationResult.warnings],
    errors: [],
    parsingErrors: [],
    rawText: input.rawText,
    sourceMetadata: {
      failedChunks: input.extracted.meta.failedChunks,
      extractionFailures: input.extractionFailures,
    },
  };
}

function translateTables(
  lineMap: Array<number | null>,
  tables?: StatementTableInfo[],
): StatementTableInfo[] {
  if (!tables || tables.length === 0) return [];
  const translated: StatementTableInfo[] = [];
  for (const table of tables) {
    const headerLineIndex = lineMap[table.headerLineIndex];
    const dataRowLineIndexes = table.dataRowLineIndexes.map(index => lineMap[index])
      .filter((m): m is number => typeof m === 'number');
    if (headerLineIndex === null || headerLineIndex === undefined || dataRowLineIndexes.length === 0) {
      continue; // unusable table — skip; other tables may still map
    }
    translated.push({ headerLineIndex, dataRowLineIndexes, columns: table.columns });
  }
  return translated;
}
