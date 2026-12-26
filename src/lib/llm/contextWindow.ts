import type { LLMProvider, FailureKind } from './types';
import type { JSONSchema } from './types';
import { LLMError } from './types';
import { getClient } from './index';
import { getLlmRuntime, sameLlmRuntime, useSettingsStore } from '@/lib/store/settingsStore';

export interface ContextWindowInfo {
  /**
   * The model's context window in tokens, or `undefined` when it could not be resolved.
   *
   * `undefined` deliberately covers two distinct cases that this resolver does NOT
   * distinguish (kept simple — for a local LLM the difference rarely matters):
   *  - the server/model list could not be reached (unavailable), or
   *  - the server was reached but the model has no exposed context length (undeterminable).
   *
   * Callers treat `undefined` as "skip the pre-flight overflow guard" — the call proceeds
   * without a budget. An unreachable server surfaces anyway as a failure at the generate
   * call itself; an undeterminable window means we proceed unguarded, which is the safe
   * default (no fabricated number).
   */
  contextLength: number | undefined;
  source: 'settings_cache' | 'listModels_fallback';
  provider: LLMProvider;
  modelId: string | null;
}

export interface ContextWindowOverrides {
  provider: LLMProvider;
  baseUrl: string;
  model: string;
}

// Estimation-error pads (spec §6; tuning values, see spec §13). estimateTokens divides
// chars by a fixed ratio, so its absolute error grows with text size — a flat token count
// is a huge pad on a small prompt and a tiny one on a large one. Each buffer is therefore
// a fraction of what it guards, not a fixed number.
// Input buffer: a fraction of the input estimate itself.
const INPUT_PERCENT = 110;
const INPUT_BUFFER_RATIO = (INPUT_PERCENT - 100) / 100;
// Output buffer: a fraction of the predicted complete answer. Admission compares
// that reserve with available room; the generation cap may use the remaining room.
const OUTPUT_PERCENT = 115;
const OUTPUT_BUFFER_RATIO = (OUTPUT_PERCENT - 100) / 100;

export interface BudgetIdentity extends ContextWindowOverrides {
  readonly task: string;
  readonly contract?: string;
  readonly mode?: string;
}

export interface BudgetProfile {
  readonly inputs: readonly { characters: number; tokens: number }[];
  readonly outputs: readonly { tokens: number; records: number; sourceCharacters: number }[];
  readonly session?: { readonly id: string; readonly inputRatio?: number; readonly outputRate?: number; readonly outputDensity?: number };
}

export interface BudgetContext {
  readonly identity: BudgetIdentity;
  readonly profile?: BudgetProfile;
  readonly sessionId?: string;
}

export type OutputDemand =
  | { readonly kind: 'fixed'; readonly tokens: number }
  | { readonly kind: 'schema'; readonly characters: number }
  | { readonly kind: 'records'; readonly records: number; readonly sourceCharacters: number;
      readonly recordCharacters: number; readonly envelopeCharacters: number };

export interface BudgetRequest {
  readonly context?: BudgetContext;
  readonly contextLimit?: number;
  readonly providerOutputLimit?: number;
  readonly taskOutputCap?: number;
  readonly messages: readonly TokenBudgetMessage[];
  readonly output: OutputDemand;
}

export type BudgetDecision = {
  readonly status: 'fits' | 'does-not-fit' | 'capacity-unknown';
  readonly inputReserve: number;
  readonly outputReserve: number;
  readonly maxOutputTokens?: number;
  readonly confidence: 'measured' | 'fallback';
};

const MAX_BUDGET_SAMPLES = 32;
const positive = (value: number) => Number.isFinite(value) && value > 0;
const nonnegative = (value: number) => Number.isFinite(value) && value >= 0;

export function tokenBudgetKey(identity: BudgetIdentity): string {
  return JSON.stringify([identity.provider, identity.baseUrl.trim().replace(/\/+$/, ''), identity.model,
    identity.task, identity.contract ?? 'budget-v1', identity.mode ?? '[0,null]']);
}

/** Persistence boundary only. Pure budget operations take this snapshot explicitly. */
export function getBudgetContext(runtime: ContextWindowOverrides, task: string, temperature = 0, topP?: number, sessionId?: string): BudgetContext {
  const identity: BudgetIdentity = { ...runtime, task, mode: JSON.stringify([temperature, topP ?? null]) };
  return { identity, profile: useSettingsStore.getState().tokenBudgetProfiles?.[tokenBudgetKey(identity)], sessionId };
}

function usableInputs(profile?: BudgetProfile): BudgetProfile['inputs'] {
  return Array.isArray(profile?.inputs) ? profile.inputs.filter(sample => sample && Number.isSafeInteger(sample.characters) && positive(sample.characters) && Number.isSafeInteger(sample.tokens) && positive(sample.tokens)) : [];
}

function usableOutputs(profile?: BudgetProfile): BudgetProfile['outputs'] {
  return Array.isArray(profile?.outputs) ? profile.outputs.filter(sample => sample && Number.isSafeInteger(sample.tokens) && positive(sample.tokens)
    && Number.isSafeInteger(sample.records) && sample.records > 0 && Number.isSafeInteger(sample.sourceCharacters) && nonnegative(sample.sourceCharacters)) : [];
}

/** Pure observation: callers persist the returned numerical profile, never source text. */
export function observeRequestUsage(input: {
  readonly profile?: BudgetProfile;
  readonly messages: readonly TokenBudgetMessage[];
  readonly usage?: { promptTokens: number; completionTokens: number };
  readonly finished: boolean;
  readonly usable: boolean;
  readonly records?: number;
  readonly sourceCharacters?: number;
  readonly sessionId?: string;
}): BudgetProfile {
  const inputs = [...usableInputs(input.profile)];
  const outputs = [...usableOutputs(input.profile)];
  const ratio = input.usage && measureInputCharsPerToken(input.messages, input.usage.promptTokens);
  const previousSession = input.profile?.session;
  let session = input.sessionId ? { ...(previousSession?.id === input.sessionId ? previousSession : {}), id: input.sessionId } : undefined;
  if (session && ratio) session = { ...session, inputRatio: Math.min(ratio, session.inputRatio && positive(session.inputRatio) ? session.inputRatio : Infinity) };
  if (ratio && input.usage) inputs.push({ characters: input.messages.reduce((sum, message) => sum + message.content.length, 0), tokens: input.usage.promptTokens });
  if (input.finished && input.usable && input.usage && Number.isSafeInteger(input.usage.completionTokens)
    && input.usage.completionTokens > 0 && input.records !== undefined && Number.isSafeInteger(input.records)
    && input.records > 0 && input.sourceCharacters !== undefined && Number.isSafeInteger(input.sourceCharacters) && nonnegative(input.sourceCharacters)) {
    outputs.push({ tokens: input.usage.completionTokens, records: input.records, sourceCharacters: input.sourceCharacters });
    if (session) session = { ...session,
      outputRate: Math.max(input.usage.completionTokens / input.records, session.outputRate && positive(session.outputRate) ? session.outputRate : 0),
      outputDensity: Math.max(input.sourceCharacters > 0 ? input.usage.completionTokens / input.sourceCharacters : 0,
        session.outputDensity && positive(session.outputDensity) ? session.outputDensity : 0) };
  }
  return { inputs: inputs.slice(-MAX_BUDGET_SAMPLES), outputs: outputs.slice(-MAX_BUDGET_SAMPLES), ...(session ? { session } : {}) };
}

/** Source content is used only for sizing, without assigning financial column roles. */
export function transactionOutputDemand(source: string, records: number): OutputDemand {
  const longest = source.split('\n').reduce((max, line) => line.split('||').reduce((length, cell) => Math.max(length, JSON.stringify(cell).length - 2), max), 0);
  const record = { date: 'x'.repeat(10), sourceDateText: 'x'.repeat(160), description: 'x'.repeat(longest),
    merchant: 'x'.repeat(longest), amount: 0, reasoning: 'x'.repeat(256), type: 'credit', localCurrency: 'XXX',
    isInternationalTransaction: false, originalCurrency: 'XXX', originalAmount: 0, confidence: 0,
    sourceLine: 0, balance: 0 };
  return { kind: 'records', records, sourceCharacters: source.length,
    recordCharacters: JSON.stringify(record).length + 5 * 23,
    envelopeCharacters: JSON.stringify({ transactions: [], tableHeader: 'x'.repeat(longest), _debug: { totalCount: 0, droppedTransactions: [] } }).length };
}

/** A non-record extraction response still reserves its schema's names and values. */
export function schemaOutputDemand(schema: JSONSchema): OutputDemand {
  const shapeLength = (value: unknown, depth: number): number => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 8) return 4;
    const entry = value as Record<string, unknown>;
    if (Array.isArray(entry.enum) && entry.enum.length) return Math.max(...entry.enum.map(item => JSON.stringify(item)?.length ?? 4));
    const type = Array.isArray(entry.type) ? entry.type.find(item => item !== 'null') : entry.type;
    if (type === 'object' && entry.properties && typeof entry.properties === 'object' && !Array.isArray(entry.properties)) {
      return 2 + Object.entries(entry.properties).reduce((sum, [key, child]) => sum + JSON.stringify(key).length + 2 + shapeLength(child, depth + 1), 0);
    }
    if (type === 'array') return 2 + shapeLength(entry.items, depth + 1);
    if (type === 'string') return 2 + (typeof entry.maxLength === 'number' && nonnegative(entry.maxLength) ? entry.maxLength : 256);
    if (type === 'boolean') return 5;
    if (type === 'number' || type === 'integer') return 24;
    return 4;
  };
  return { kind: 'schema', characters: shapeLength(schema, 0) };
}

function outputReserve(demand: OutputDemand, context?: BudgetContext): number {
  if (demand.kind === 'fixed') {
    if (!nonnegative(demand.tokens)) throw new RangeError('Invalid fixed output requirement');
    return Math.ceil(demand.tokens);
  }
  if (demand.kind === 'schema') {
    if (!nonnegative(demand.characters)) throw new RangeError('Invalid response size');
    // A summary describes the statement once, regardless of the number of lines.
    // The session's per-character density is only meaningful for repeated rows.
    const totals = usableOutputs(context?.profile).filter(sample => sample.records === 1).map(sample => sample.tokens);
    const session = context?.profile?.session;
    if (context?.sessionId && session?.id === context.sessionId && session.outputRate && positive(session.outputRate)) {
      totals.push(session.outputRate);
    }
    return totals.length ? paddedOutput(Math.max(...totals)) : reserveCharacters(demand.characters, OUTPUT_PERCENT);
  }
  if (!Number.isSafeInteger(demand.records) || demand.records < 0 || !nonnegative(demand.sourceCharacters)
    || !nonnegative(demand.recordCharacters) || !nonnegative(demand.envelopeCharacters)) throw new RangeError('Invalid record output requirement');
  const observations = usableOutputs(context?.profile);
  const currentWidth = demand.sourceCharacters / Math.max(1, demand.records);
  const rates = observations.map(sample => sample.tokens / sample.records
    * Math.max(1, currentWidth / Math.max(1, sample.sourceCharacters / sample.records)));
  const session = context?.profile?.session;
  if (context?.sessionId && session?.id === context.sessionId && session.outputRate && positive(session.outputRate)) rates.push(session.outputRate);
  if (context?.sessionId && session?.id === context.sessionId && session.outputDensity && positive(session.outputDensity)) rates.push(currentWidth * session.outputDensity);
  return demand.records > 0 && rates.length
    ? paddedOutput(demand.records * Math.max(...rates))
    : reserveCharacters(demand.recordCharacters * demand.records + demand.envelopeCharacters, OUTPUT_PERCENT);
}

// Applying a ratio before rounding up can turn an exact integer into n + epsilon.
function reserveCharacters(characters: number, percent: number, ratio = CHARS_PER_TOKEN): number {
  // Scale the one-decimal fallback to tenths. Dividing by 2.3 first can
  // push an exact integer just above its boundary before the ceiling.
  return Math.ceil(characters * (percent / 10) / (ratio * 10));
}

function paddedOutput(tokens: number): number {
  return Math.ceil(tokens * OUTPUT_PERCENT / 100);
}

/** All admission and generation-cap arithmetic is shared by planners and dispatch. */
export function estimateRequestBudget(request: BudgetRequest): BudgetDecision {
  const characters = request.messages.reduce((sum, message) => sum + message.content.length, 0);
  const ratio = getInputCharsPerToken(request.context, characters);
  const inputReserve = reserveCharacters(characters, INPUT_PERCENT, ratio);
  const reserve = outputReserve(request.output, request.context);
  if (!Number.isSafeInteger(inputReserve) || !Number.isSafeInteger(reserve)) throw new RangeError('Invalid token estimate');
  for (const limit of [request.contextLimit, request.providerOutputLimit, request.taskOutputCap]) {
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) throw new RangeError('Invalid model/task token limit');
  }
  const confidence = usableInputs(request.context?.profile).length ? 'measured' : 'fallback';
  if (request.contextLimit === undefined) {
    const maxOutputTokens = request.taskOutputCap === undefined ? request.providerOutputLimit
      : Math.min(request.taskOutputCap, request.providerOutputLimit ?? Infinity);
    return { status: maxOutputTokens !== undefined && maxOutputTokens < reserve ? 'does-not-fit' : 'capacity-unknown',
      inputReserve, outputReserve: reserve, maxOutputTokens, confidence };
  }
  const available = Math.max(0, Math.floor(Math.min(request.contextLimit - inputReserve,
    request.providerOutputLimit ?? Infinity, request.taskOutputCap ?? Infinity)));
  return { status: available >= reserve && available > 0 ? 'fits' : 'does-not-fit', inputReserve,
    outputReserve: reserve, maxOutputTokens: available, confidence };
}

// Starting estimate only. Dense numeric text may consume more tokens.
export const CHARS_PER_TOKEN = 2.3;

export interface TokenBudgetMessage {
  readonly role: string;
  readonly content: string;
}

/** Measure the same complete message content whose usage the provider reports.
 * Framing is represented in the reported token count, not invented as extra text.
 * Missing/cached-zero or invalid usage must not become a usable measurement. */
export function measureInputCharsPerToken(
  messages: readonly TokenBudgetMessage[], promptTokens: number,
): number | null {
  if (!Number.isSafeInteger(promptTokens) || promptTokens <= 0) return null;
  const characters = messages.reduce((total, message) => total + message.content.length, 0);
  if (!Number.isSafeInteger(characters) || characters <= 0) return null;
  const ratio = characters / promptTokens;
  return Number.isFinite(ratio) && ratio > 0 ? ratio : null;
}

// Under the same task contract the fixed instructions are shared. A longer
// request adds variable data whose token cost a short example cannot predict.
// Require two observations covering that size before relaxing the fallback.
// Higher measured cost always applies, including the current session floor.
function getInputCharsPerToken(context: BudgetContext | undefined, characters: number): number {
  const samples = usableInputs(context?.profile);
  const ratios = samples.map(sample => sample.characters / sample.tokens);
  const session = context?.profile?.session;
  if (context?.sessionId && session?.id === context.sessionId && session.inputRatio && positive(session.inputRatio)) ratios.push(session.inputRatio);
  if (samples.filter(sample => sample.characters >= characters).length < 2) ratios.push(CHARS_PER_TOKEN);
  return Math.min(...ratios);
}

/**
 * Estimate token count from character count using the measured CHARS_PER_TOKEN ratio.
 * Heuristic — not a real tokenizer. Shared across all token-budget code so the ratio
 * lives in one place.
 */
export function estimateTokens(text: string, context?: BudgetContext): number {
  return Math.ceil(text.length / getInputCharsPerToken(context, text.length));
}

// Fundamental rule (spec §6): i + o ≤ C. The three functions below are the closed-form
// computations of that rule for the overflow guard (Q1), the non-linear/cap-output regime
// (Q2), and the linear-coupled/per-item regime (Q3). All return `undefined` when the window
// is unknown (caller skips the guard) and `0` when nothing fits (overflow — caller must not
// call). Buffers fold in as ×(1+ratio) terms.

/**
 * Q1 — overflow guard. Given the FULL input text (system prompt + user prompt), returns the
 * output room after the input reserve. No hardcoded system-prompt add — the caller
 * passes the real full input (system prompt is caller-supplied, spec §10). Never negative
 * (the expected-answer safety allowance belongs to admission, not this cap).
 */
export function calculateMaxOutputTokens(
  contextWindow: number | undefined,
  inputText: string,
  context?: BudgetContext,
): number | undefined {
  return estimateRequestBudget({ context, contextLimit: contextWindow,
    messages: [{ role: 'user', content: inputText }], output: { kind: 'fixed', tokens: 0 } }).maxOutputTokens;
}

/**
 * Q2 — non-linear regime. Given the fixed (non-variable) input text and an output cap `O`
 * the caller chooses, returns token room for VARIABLE input data: `C − F − O − buffers`.
 * Used when output does not scale predictably with input (chat retrieved context).
 */
export function calculateMaxInputTokens(
  contextWindow: number | undefined,
  fixedInput: string | number,
  outputCapTokens: number,
  context?: BudgetContext,
): number | undefined {
  if (!contextWindow) return undefined;

  const totalFixed = Math.ceil(fixedInputTokens(fixedInput, context) * (1 + INPUT_BUFFER_RATIO));
  const totalOutput = Math.ceil(outputCapTokens);
  if (totalFixed + totalOutput >= contextWindow) return 0;

  return Math.max(0, Math.floor((contextWindow - totalFixed - totalOutput) / (1 + INPUT_BUFFER_RATIO)));
}

/**
 * Resolve a caller's "fixed input" to a token count. Most callers pass the literal text
 * (estimated here); callers with a pre-measured overhead (e.g. chunking's transactions-prompt
 * overhead) pass a token count directly, avoiding re-estimation of a known value.
 */
function fixedInputTokens(fixedInput: string | number, context?: BudgetContext): number {
  return typeof fixedInput === 'number' ? fixedInput : estimateTokens(fixedInput, context);
}

/**
 * Q3 — linear-coupled regime. Given per-item input `a` and output `b` tokens (both scale with
 * the item count), returns the max item count that fits: `(C − F − buffers) / (a + b)`.
 * Used when output grows with input (transaction extraction, chunking, categorization).
 * `fixedInput` is the non-variable input — a string (estimated) or a pre-measured token count.
 */
export function calculateMaxItems(
  contextWindow: number | undefined,
  fixedInput: string | number,
  inputTokensPerItem: number,
  outputTokensPerItem: number,
  context?: BudgetContext,
): number | undefined {
  if (!contextWindow) return undefined;

  const totalFixed = Math.ceil(fixedInputTokens(fixedInput, context) * (1 + INPUT_BUFFER_RATIO));
  const perItem =
    inputTokensPerItem * (1 + INPUT_BUFFER_RATIO) + outputTokensPerItem * (1 + OUTPUT_BUFFER_RATIO);
  if (perItem <= 0) return 0;

  return Math.max(0, Math.floor((contextWindow - totalFixed) / perItem));
}

// Below this floor, preflight overflow is classified `model-too-small` (the model is
// fundamentally too small for the feature); otherwise `input-too-large` (the request as
// built is too big). Starting value — spec §13 (calibrate live).
export const MIN_VIABLE_CONTEXT_TOKENS = 2048;

/**
 * Classify a preflight overflow (when calculateMaxOutputTokens returned 0) into the kind the
 * caller throws as an LLMError (spec §7). Never dispatched to the provider.
 */
export function overflowKind(contextWindow: number | undefined): FailureKind {
  return contextWindow !== undefined && contextWindow < MIN_VIABLE_CONTEXT_TOKENS
    ? 'model-too-small'
    : 'input-too-large';
}

export async function getContextWindowInfo(
  overrides?: ContextWindowOverrides,
  signal?: AbortSignal,
): Promise<ContextWindowInfo> {
  if (signal?.aborted) throw new LLMError('Model discovery cancelled', 'cancelled');
  const settings = useSettingsStore.getState();
  const provider = overrides?.provider ?? settings.llmProvider;
  const baseUrl = overrides?.baseUrl ?? settings.llmServerUrl;
  const modelId = overrides?.model ?? settings.llmModel;
  const cached = settings.llmModelContextLength;

  if (modelId && cached !== null && Number.isSafeInteger(cached) && cached > 0
    && sameLlmRuntime({ provider, baseUrl, model: modelId }, getLlmRuntime(settings))) {
    return {
      contextLength: cached,
      source: 'settings_cache',
      provider,
      modelId,
    };
  }

  try {
    const client = getClient(provider);
    const models = signal ? await client.listModels(baseUrl, modelId ?? undefined, signal)
      : await client.listModels(baseUrl, modelId ?? undefined);
    const match = modelId
      ? models.find((m) => m.id === modelId)
      : models[0];

    const capacity = match?.contextLength;
    const contextLength = capacity !== undefined && Number.isSafeInteger(capacity) && capacity > 0 ? capacity : undefined;
    // Read-only: do not write the settings store. The cache is owned by model
    // selection (onboarding/settings UI), not by this lookup.

    return {
      contextLength,
      source: 'listModels_fallback',
      provider,
      modelId,
    };
  } catch {
    if (signal?.aborted) throw new LLMError('Model discovery cancelled', 'cancelled');
    return {
      contextLength: undefined,
      source: 'listModels_fallback',
      provider,
      modelId,
    };
  }
}
