/**
 * Per-model token-ratio calibration.
 *
 * The whole token-budget system rests on chars/token ratios. A single universal 2.3
 * (calibrated on qwen3-4b) is wrong for every other model, and OUTPUT_TOKENS_PER_LINE = 5 was
 * a ~20x underestimate that truncated transaction output. Instead, measure the real model.
 *
 * The probe sends a fixed sample, asks the model to extract it as transaction JSON, and reads
 * the server-reported prompt/completion token counts (both adapters already capture these).
 *   inputCharsPerToken       = fullPrompt.length / promptTokens
 *   outputTokensPerInputLine = completionTokens / sampleLineCount
 * The output figure folds in both the tokenizer rate and the model's JSON verbosity.
 *
 * Why the two ratios use different units — each is in the unit forced by what's known on
 * that side. Input is raw text already in hand, so input tokens = chars ÷ (chars/token).
 * Output doesn't exist yet; the only available predictor of its size is how many
 * transactions the model will emit, which tracks the input line count, so output tokens =
 * lines × (tokens/line). Both ratios are model-intrinsic (tokenizer rate; JSON verbosity)
 * and transfer across statements; the statement-specific part (chars per line) is measured
 * live at chunk time, not baked into either ratio. At the chunker the two become
 * commensurable — tokens-per-line on both sides — and are summed in calculateMaxItems.
 * Storing the output side as chars/token instead would be mathematically equivalent but
 * would need a second stored number (output chars per line) to be usable, and would
 * recombine to this same value.
 *
 * See docs/superpowers/specs/2026-08-12-token-ratio-calibration-design.md.
 */
import { getClient } from './index';
import type { LLMRuntimeConfig, TokenUsage } from './types';
import { useSettingsStore, calibrationKey, type CalibrationRatios } from '@/lib/store/settingsStore';
import { debugLog, debugWarn } from '@/lib/utils/debug';
import { EXTRACTION_SYSTEM_PROMPT } from './prompts';
import { CC_TRANSACTIONS_SCHEMA } from '@/lib/parsers/prompts';

// A large, realistic block of statement lines (date, merchant + city, amount, DR/CR). Currency is
// omitted: per-line currency codes aren't reliably present in real statements (this app's INR
// statements carry currency at statement level), and the measurement is insensitive to it anyway
// (3-letter ASCII codes tokenize like the merchant words already present, and output cost is set
// by the instruction's field set, not the input content).
// Large relative to the one-line instruction so promptTokens is dominated by the sample, making
// the measured ratio representative of statement text rather than instruction prose.
export const CALIBRATION_SAMPLE = [
  '100||04/03/2026 09:15||STARBUCKS MUMBAI||||450.00||l',
  '101||05/03/2026 12:10||AMAZON RETAIL BENGALURU||||2,399.00||l',
  '102||06/03/2026 18:45||BIG BASKET GROCERY||||1,850.50||l',
  '103||07/03/2026 00:00||SALARY CREDIT HYDERABAD||||+ 95,000.00||l',
  '104||08/03/2026 21:00||NETFLIX SUBSCRIPTION||||649.00||l',
  '105||09/03/2026 08:30||UBER RIDES BENGALURU||||320.00||l',
  '106||10/03/2026 13:20||SWIGGY FOOD ORDER||||540.00||l',
  '107||11/03/2026 10:05||ELECTRICITY BILL MUMBAI||||2,100.00||l',
  '108||12/03/2026 17:40||PHONEPE TRANSFER FRIEND||||1,000.00||l',
  '109||13/03/2026 19:00||BOOKMYSHOW TICKETS||||720.00||l',
  '110||14/03/2026 07:50||FUEL BP PETROL PUMP||||3,500.00||l',
  '111||15/03/2026 00:00||INTEREST CREDIT SAVINGS||||+ 12.40||l',
  '112||16/03/2026 14:10||ZOMATO FOOD DELIVERY||||610.00||l',
  '113||17/03/2026 16:25||FLIPKART ELECTRONICS||||4,999.00||l',
  '114||18/03/2026 06:30||GYM MEMBERSHIP ANNUAL||||8,000.00||l',
  '115||19/03/2026 11:45||ATM CASH WITHDRAWAL||||2,000.00||l',
  '116||20/03/2026 22:05||GOOGLE CLOUD SERVICES||||1,200.00||l',
  '117||21/03/2026 09:00||INSURANCE PREMIUM||||5,600.00||l',
  '118||22/03/2026 08:15||BROADBILL FIBER NET||||999.00||l',
  '119||23/03/2026 12:35||MEDPLUS PHARMACY||||245.00||l',
].join('\n');

// Mirror the production CC transaction output contract so the measured completion size includes
// the current fields (reasoning, sourceLine, currency metadata, and the transaction envelope).
// The prompt remains intentionally short: input calibration must be dominated by the sample, not
// by the full extraction rulebook. The production system prompt/schema are still sent below.
export const CALIBRATION_INSTRUCTION =
  'Extract every transaction line below into the JSON object {"transactions":[...]} with each ' +
  'element containing date, description, amount, reasoning, type ("debit" or "credit"), ' +
  'localCurrency, isInternationalTransaction, originalCurrency, originalAmount, confidence, ' +
  'and sourceLine. Include tableHeader and _debug.totalCount when applicable. Return ONLY JSON.';

function buildProbePrompt(): string {
  return `${CALIBRATION_INSTRUCTION}\n\n${CALIBRATION_SAMPLE}`;
}

/**
 * Pure derivation. Returns null when the reported counts are unusable (missing or zero —
 * Ollama reports prompt_eval_count = 0 when the prompt is cached; some LM Studio builds return
 * null usage). Never throws on bad input.
 */
export function deriveRatios(
  prompt: string,
  usage: TokenUsage | undefined,
  sampleLineCount: number,
): CalibrationRatios | null {
  if (!usage) return null;
  // Strictly-positive (not just falsy): a buggy server reporting 0, negative, or NaN counts must
  // fall back to defaults rather than produce a negative/Infinity ratio that poisons chunk budgets.
  if (!(usage.promptTokens > 0) || !(usage.completionTokens > 0)) return null;
  if (sampleLineCount <= 0) return null;
  return {
    inputCharsPerToken: prompt.length / usage.promptTokens,
    outputTokensPerInputLine: usage.completionTokens / sampleLineCount,
  };
}

/**
 * Run the probe against the model and return the measured ratios, or null on any failure
 * (network, timeout, unusable usage). Calibration is an optimization, never a gate — callers
 * fall back to the defaults on null.
 */
export async function runCalibrationProbe(
  llmConfig: LLMRuntimeConfig,
  signal?: AbortSignal,
): Promise<CalibrationRatios | null> {
  const prompt = buildProbePrompt();
  const sampleLineCount = CALIBRATION_SAMPLE.split('\n').length;
  // Emit a start marker so a probe that hangs is visible in the console WHILE in flight.
  // Without this the only logs are on completion/failure, so a stuck probe is invisible —
  // the onboarding-stuck-on-step-3 bug was silent for exactly this reason.
  debugLog(
    'Calibration',
    `Probing ${llmConfig.provider}/${llmConfig.model} — ${sampleLineCount} sample lines, up to 180s…`,
  );
  try {
    const client = getClient(llmConfig.provider);
    // Use the same system prompt and structured-output options as production extraction. The
    // probe is measuring the current integration, not a simplified prompt that can drift away
    // from the real request shape.
    const result = await client.generateWithUsage(
      llmConfig.baseUrl,
      llmConfig.model,
      prompt,
      {
        temperature: 0,
        responseFormat: 'json',
        responseSchema: CC_TRANSACTIONS_SCHEMA,
        schemaName: 'transactions',
        systemPrompt: EXTRACTION_SYSTEM_PROMPT,
        stage: 'calibration',
        signal,
        // 180s is the failure ceiling, not the expected time. A 20-line probe emits ~1,960
        // tokens (20 × ~98 tokens/line of real extraction verbosity) — ~30-100s on local
        // 1-4B hardware, the parsing default per CLAUDE.md. The sample was 40 lines (~3,900
        // tokens) and reliably timed out on slower/cold models because generation, not prompt
        // eval, is the cost; halving it keeps the rate measurement (input chars/token averages
        // fine at 20 lines; output tokens/line over-reserves slightly — the safe direction)
        // while cutting generation in half. A particularly cold/slow run may still time out
        // and fall back to DEFAULT_OUTPUT_TOKENS_PER_LINE; calibration is an optimization,
        // never a gate. One-time per model (cached in settingsStore).
        timeout: 180_000,
      },
    );
    const ratios = deriveRatios(prompt, result.usage, sampleLineCount);
    if (!ratios) {
      debugWarn('Calibration', 'Probe returned unusable usage; falling back to defaults', result.usage);
    } else {
      debugLog('Calibration', `Measured inputCharsPerToken=${ratios.inputCharsPerToken.toFixed(2)} outputTokensPerInputLine=${ratios.outputTokensPerInputLine.toFixed(1)}`);
    }
    return ratios;
  } catch (e) {
    debugWarn('Calibration', `Probe failed; falling back to defaults: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

// In-flight probes, keyed by the explicit (provider, model) config. A concurrent caller — e.g.
// the import-start backstop firing while onboarding is still probing — gets the same provider
// request instead of starting a second one. The shared request deliberately has no caller's
// AbortSignal: each caller races its own wait against its own signal below, so cancelling one
// caller cannot abort or strand another caller.
const inflightCalibration = new Map<string, Promise<void>>();

function waitForCalibrationOrAbort(
  calibration: Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) return calibration;
  if (signal.aborted) return Promise.resolve();

  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', finish);
      resolve();
    };

    signal.addEventListener('abort', finish, { once: true });
    calibration.then(finish, finish);
  });
}

/**
 * Ensure the current (provider, model) is calibrated. Cache hit → no-op. A probe already in
 * flight for this key → await that same probe. Cache miss → probe and store. On probe failure,
 * leaves the cache empty so consumers fall back to the defaults. Never throws.
 */
export async function ensureModelCalibrated(
  llmConfig: LLMRuntimeConfig,
  signal?: AbortSignal,
): Promise<void> {
  const s = useSettingsStore.getState();
  const key = calibrationKey(llmConfig.provider, llmConfig.model);
  if (key && s.calibrationByModel[key]) {
    return; // cache hit — this (provider, model) was probed before
  }
  if (key && inflightCalibration.has(key)) {
    return waitForCalibrationOrAbort(inflightCalibration.get(key)!, signal);
  }
  // The shared request is independent of any one caller. A caller that aborts stops waiting
  // through waitForCalibrationOrAbort, while another caller can continue using the same probe.
  const promise = runCalibrationProbe(llmConfig).then((ratios) => {
    if (ratios) {
      useSettingsStore.getState().setModelCalibrationFor(llmConfig.provider, llmConfig.model, ratios);
    }
  });
  if (key) {
    inflightCalibration.set(key, promise);
    // Clear on settle so a failed/timed-out probe can be retried on the next trigger. Attach
    // both handlers directly; an ignored finally() promise would become an unhandled rejection
    // if the cache write ever failed.
    const clearInflight = () => inflightCalibration.delete(key);
    promise.then(clearInflight, clearInflight);
  }
  return waitForCalibrationOrAbort(promise, signal);
}
