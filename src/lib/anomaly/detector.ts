/**
 * Anomaly Detection Algorithm
 *
 * Detects unusual transactions using statistical analysis:
 * - Amount anomalies (per-category z-score)
 * - Duplicate transactions (same amount, similar merchant, within window)
 * - Frequency anomalies (multiple charges to same merchant)
 */

import { Transaction, FrequencyPeriod, AnomalyType } from '@/types';
import { AnomalyDetail, CategoryStats, ANOMALY_CONFIG } from './types';
import { hasRole } from '@/lib/analytics';
import { createCurrencyDecimalFormatter } from '@/lib/currencyPrecision';
import { billedCurrency, categoryKey, calculateCategoryStats } from './categoryStats';

/**
 * Exact distance up to the supplied limit; larger distances return limit + 1.
 * Only two rows are retained. A bounded diagonal and row minimum allow duplicate
 * checks to stop once the required similarity is impossible.
 */
function editDistance(left: string, right: string, limit: number): number {
  if (left.length > right.length) [left, right] = [right, left];
  if (right.length - left.length > limit) return limit + 1;
  let previous = Array.from({ length: left.length + 1 }, (_, index) => index <= limit ? index : Infinity);
  let current = new Array<number>(left.length + 1).fill(Infinity);
  for (let row = 1; row <= right.length; row++) {
    const start = Math.max(1, row - limit);
    const end = Math.min(left.length, row + limit);
    current[0] = row <= limit ? row : Infinity;
    if (start > 1) current[start - 1] = Infinity;
    let minimum = current[0];
    for (let column = start; column <= end; column++) {
      current[column] = Math.min(previous[column] + 1, current[column - 1] + 1,
        previous[column - 1] + (left[column - 1] === right[row - 1] ? 0 : 1));
      minimum = Math.min(minimum, current[column]);
    }
    if (end < left.length) current[end + 1] = Infinity;
    if (minimum > limit) return limit + 1;
    [previous, current] = [current, previous];
  }
  return previous[left.length];
}

function descriptionsMatch(left: string, right: string, cache: Map<string, boolean>): boolean {
  if (left === right) return true;
  const length = Math.max(left.length, right.length);
  const threshold = ANOMALY_CONFIG.duplicateMerchantSimilarity;
  if (1 - Math.abs(left.length - right.length) / length < threshold) return false;
  const key = JSON.stringify(left < right ? [left, right] : [right, left]);
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  // Ceil avoids rejecting exact boundaries due to floating-point subtraction.
  // The final comparison retains the original score/threshold calculation.
  const limit = Math.ceil((1 - threshold) * length);
  const matches = 1 - editDistance(left, right, limit) / length >= threshold;
  // This scan-local FIFO bounds retained description pairs, not candidates.
  // Eviction only causes recomputation; it cannot suppress a duplicate.
  if (cache.size >= 1024) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, matches);
  return matches;
}

interface FrequencyCounts {
  within24h: number;
  within7d: number;
}

interface FrequencyEntry {
  id: string;
  time: number;
}

interface DuplicateEntry {
  transaction: Transaction;
  time: number;
  order: number;
  description: string;
}

const DUPLICATE_WINDOW_MS = ANOMALY_CONFIG.duplicateWindowHours * 60 * 60 * 1000;

interface PrecomputedIndexes {
  amountBuckets: Map<string, Map<number, DuplicateEntry[]>>;
  duplicateSimilarityCache: Map<string, boolean>;
  frequencyCountsByTxnId: Map<string, FrequencyCounts>;
}

const formatters = new Map<string, (amount: number) => string>();

// Compare the billed values at display precision. Subtracting floating-point
// amounts makes even a one-paisa difference depend on the price.
function billedAmountKey(txn: Transaction): string | undefined {
  const code = billedCurrency(txn);
  if (!Number.isFinite(txn.amount) || !/^[A-Z]{3}$/.test(code)) return undefined;
  let format = formatters.get(code);
  if (!format) {
    format = createCurrencyDecimalFormatter(code);
    formatters.set(code, format);
  }
  return code + ':' + format(Math.abs(txn.amount));
}

function computeWindowCountsById(
  entries: readonly FrequencyEntry[],
  windowMs: number
): Map<string, number> {
  const counts = new Map<string, number>();
  const windowEnds: number[] = [];
  let right = 0;
  // Entries are sorted. Each start defines one genuine, inclusive window.
  for (let start = 0; start < entries.length; start++) {
    while (
      right + 1 < entries.length &&
      entries[right + 1].time - entries[start].time <= windowMs
    ) {
      right++;
    }
    windowEnds.push(right);
  }

  // For every member, find the largest actual window containing it. A deque
  // keeps only undominated starts; overlapping windows are never joined.
  // A later start expires no earlier, so it supersedes smaller/equal counts.
  const candidates: number[] = [];
  let head = 0;
  for (let index = 0; index < entries.length; index++) {
    while (head < candidates.length && windowEnds[candidates[head]] < index) head++;
    const count = windowEnds[index] - index + 1;
    while (candidates.length > head) {
      const last = candidates[candidates.length - 1];
      if (windowEnds[last] - last + 1 > count) break;
      candidates.pop();
    }
    candidates.push(index);
    const largest = candidates[head];
    counts.set(entries[index].id, windowEnds[largest] - largest + 1);
  }

  return counts;
}

function computeFrequencyCountsById(entries: FrequencyEntry[]): Map<string, FrequencyCounts> {
  entries.sort((a, b) => a.time - b.time);
  const dayMs = 24 * 60 * 60 * 1000;
  const counts24h = computeWindowCountsById(entries, dayMs);
  const counts7d = computeWindowCountsById(entries, 7 * dayMs);
  return new Map(entries.map(entry => [entry.id, {
    within24h: counts24h.get(entry.id) ?? 1,
    within7d: counts7d.get(entry.id) ?? 1,
  }]));
}

function buildIndexes(transactions: Transaction[]): PrecomputedIndexes {
  const expenses = transactions.filter((t) => hasRole(t, 'spend'));

  const amountBuckets: PrecomputedIndexes['amountBuckets'] = new Map();
  for (const [order, txn] of expenses.entries()) {
    const time = txn.date.getTime();
    if (!Number.isFinite(time)) continue;
    const key = billedAmountKey(txn);
    if (!key) continue;
    let byTime = amountBuckets.get(key);
    if (!byTime) {
      byTime = new Map();
      amountBuckets.set(key, byTime);
    }
    const timeKey = Math.floor(time / DUPLICATE_WINDOW_MS);
    const entry = { transaction: txn, time, order, description: txn.description.toLowerCase().trim() };
    const bucket = byTime.get(timeKey);
    if (bucket) bucket.push(entry);
    else byTime.set(timeKey, [entry]);
  }

  const byMerchant = new Map<string, FrequencyEntry[]>();
  for (const txn of expenses) {
    const merchant = extractMerchant(txn.description);
    const time = txn.date.getTime();
    if (!Number.isFinite(time)) continue;
    const list = byMerchant.get(merchant);
    if (list) list.push({ id: txn.id, time });
    else byMerchant.set(merchant, [{ id: txn.id, time }]);
  }

  const frequencyCountsByTxnId = new Map<string, FrequencyCounts>();
  for (const merchantEntries of byMerchant.values()) {
    for (const [id, counts] of computeFrequencyCountsById(merchantEntries)) {
      frequencyCountsByTxnId.set(id, counts);
    }
  }

  return { amountBuckets, duplicateSimilarityCache: new Map(), frequencyCountsByTxnId };
}

/** Merge the few intersecting time partitions in original input order. */
function* indexedDuplicateCandidates(key: string, time: number, indexes: PrecomputedIndexes): Generator<DuplicateEntry> {
  const byTime = indexes.amountBuckets.get(key);
  if (!byTime) return;
  const first = Math.floor((time - DUPLICATE_WINDOW_MS) / DUPLICATE_WINDOW_MS);
  const last = Math.floor((time + DUPLICATE_WINDOW_MS) / DUPLICATE_WINDOW_MS);
  const partitions: Array<{ entries: DuplicateEntry[]; next: number }> = [];
  for (let timeKey = first; timeKey <= last; timeKey++) {
    const entries = byTime.get(timeKey);
    if (entries) partitions.push({ entries, next: 0 });
  }
  while (true) {
    let selected: typeof partitions[number] | undefined;
    for (const partition of partitions) {
      if (partition.next < partition.entries.length && (!selected ||
        partition.entries[partition.next].order < selected.entries[selected.next].order)) selected = partition;
    }
    if (!selected) break;
    yield selected.entries[selected.next++];
  }
}

/**
 * Extract merchant name from description (simplified)
 * Takes first few words, removes common prefixes
 */
function extractMerchant(description: string): string {
  return description
    .replace(/^[A-Z]{2,4}\s*\*\s*/i, '') // Remove codes like "AMZN *", "GOOG *"
    .replace(/^\d+\s+/, '') // Remove leading numbers
    .split(/\s+/)
    .slice(0, 3)
    .join(' ')
    .toLowerCase();
}

/**
 * Detect amount anomaly for a single transaction
 */
function detectAmountAnomaly(
  txn: Transaction,
  categoryStats: Record<string, CategoryStats>
): AnomalyDetail | null {
  if (!hasRole(txn, 'spend')) return null;

  const stats = categoryStats[categoryKey(txn)];
  if (!stats || stats.stdDev === 0) return null;

  const amount = Math.abs(txn.amount);
  const deviation = (amount - stats.mean) / stats.stdDev;

  if (deviation > ANOMALY_CONFIG.amountStdDevThreshold) {
    return { type: 'high_amount', amountDeviation: deviation };
  }

  if (deviation < -ANOMALY_CONFIG.amountStdDevThreshold) {
    return { type: 'low_amount', amountDeviation: deviation };
  }

  return null;
}

/** Candidates already share the same billed currency and rounded amount. */
function isDuplicateMatch(
  txn: Transaction,
  other: Transaction,
  time: number,
  description: string,
  otherTime: number,
  otherDescription: string,
  cache: Map<string, boolean>,
): boolean {
  return other.id !== txn.id && hasRole(other, 'spend') && Number.isFinite(otherTime) &&
    Math.abs(otherTime - time) <= DUPLICATE_WINDOW_MS &&
    descriptionsMatch(description, otherDescription, cache);
}

/** All currently saved rows that satisfy the detector's duplicate rule. */
export function findDuplicateMatches(txn: Transaction, allTransactions: Transaction[]): Transaction[] {
  if (!hasRole(txn, 'spend')) return [];
  const time = txn.date.getTime();
  const key = billedAmountKey(txn);
  if (!key || !Number.isFinite(time)) return [];
  const description = txn.description.toLowerCase().trim();
  const cache = new Map<string, boolean>();
  return allTransactions.filter(other => billedAmountKey(other) === key && isDuplicateMatch(txn, other, time, description,
    other.date.getTime(), other.description.toLowerCase().trim(), cache));
}

/** Detect one counterpart for the saved anomaly detail. */
function detectDuplicate(txn: Transaction, indexes: PrecomputedIndexes): AnomalyDetail | null {
  if (!hasRole(txn, 'spend')) return null;

  const time = txn.date.getTime();
  const key = billedAmountKey(txn);
  if (!key || !Number.isFinite(time)) return null;
  const description = txn.description.toLowerCase().trim();
  for (const candidate of indexedDuplicateCandidates(key, time, indexes)) {
    const other = candidate.transaction;
    if (isDuplicateMatch(txn, other, time, description, candidate.time, candidate.description,
      indexes.duplicateSimilarityCache)) {
      return { type: 'duplicate', duplicateOf: other.id };
    }
  }
  return null;
}

/**
 * Detect frequency anomaly (multiple charges to same merchant)
 */
function detectFrequencyAnomaly(txn: Transaction, indexes: PrecomputedIndexes): AnomalyDetail | null {
  const counts = indexes.frequencyCountsByTxnId.get(txn.id);
  if (!counts) return null;

  if (counts.within24h >= ANOMALY_CONFIG.frequencyThreshold24h) {
    return {
      type: 'unusual_frequency',
      frequencyCount: counts.within24h,
      frequencyPeriod: FrequencyPeriod.TwentyFourHours,
    };
  }

  if (counts.within7d >= ANOMALY_CONFIG.frequencyThreshold7d) {
    return {
      type: 'unusual_frequency',
      frequencyCount: counts.within7d,
      frequencyPeriod: FrequencyPeriod.SevenDays,
    };
  }

  return null;
}
/** Source facts used by duplicate/frequency detection, independent of flag metadata. */
function samePatternInputs(left: Transaction, right: Transaction): boolean {
  return left.id === right.id && left.date.getTime() === right.date.getTime() &&
    left.amount === right.amount && billedCurrency(left) === billedCurrency(right) &&
    left.description === right.description &&
    hasRole(left, 'spend') === hasRole(right, 'spend');
}

/** Frequency depends on merchant, date and spending role, not every narration edit. */
function sameFrequencyMembership(left: Transaction, right: Transaction): boolean {
  const leftSpends = hasRole(left, 'spend');
  return left.date.getTime() === right.date.getTime() && leftSpends === hasRole(right, 'spend') &&
    (!leftSpends || extractMerchant(left.description) === extractMerchant(right.description));
}

/** Metadata-only writes must not run a new ledger scan. Row order affects duplicate targets. */
export function anomalyInputsEqual(previous: readonly Transaction[], next: readonly Transaction[]): boolean {
  return previous.length === next.length && previous.every((row, index) =>
    samePatternInputs(row, next[index]) && row.category.id === next[index].category.id);
}

function changedAnomalyContext(previous: readonly Transaction[], next: readonly Transaction[]) {
  const before = new Map(previous.map(row => [row.id, row]));
  const after = new Map(next.map(row => [row.id, row]));
  const patternIds = new Set<string>();
  const amountCategories = new Set<string>();
  const frequencyTimes = new Map<string, number[]>();
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(id);
    const current = after.get(id);
    const changedPattern = !old || !current || !samePatternInputs(old, current);
    if (changedPattern) patternIds.add(id);
    if (!old || !current || !sameFrequencyMembership(old, current)) {
      for (const row of [old, current]) {
        if (!row || !hasRole(row, 'spend')) continue;
        const key = extractMerchant(row.description);
        const time = row.date.getTime();
        const times = frequencyTimes.get(key);
        if (times) times.push(time);
        else frequencyTimes.set(key, [time]);
      }
    }
    if (!old || !current || old.amount !== current.amount || categoryKey(old) !== categoryKey(current) ||
      hasRole(old, 'spend') !== hasRole(current, 'spend')) {
      if (old && hasRole(old, 'spend')) amountCategories.add(categoryKey(old));
      if (current && hasRole(current, 'spend')) amountCategories.add(categoryKey(current));
    }
  }
  for (const times of frequencyTimes.values()) times.sort((a, b) => a - b);
  return { before, patternIds, amountCategories, frequencyTimes };
}

function changedFrequencyWindow(times: readonly number[], time: number, duration: number): boolean {
  let low = 0;
  let high = times.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (times[middle] < time - duration) low = middle + 1;
    else high = middle;
  }
  return low < times.length && times[low] <= time + duration;
}

function preserveAnomalyDismissal(
  transaction: Transaction,
  types: Transaction['anomalyTypes'],
  details: NonNullable<Transaction['anomalyDetails']>,
  context: ReturnType<typeof changedAnomalyContext>,
): boolean {
  const previous = context.before.get(transaction.id);
  if (!previous?.isAnomaly || !previous.anomalyDismissed || context.patternIds.has(transaction.id)) return false;
  if ([...(previous.anomalyTypes ?? [])].sort().join('|') !== [...(types ?? [])].sort().join('|')) return false;
  if (previous.anomalyDetails?.duplicateOf !== details.duplicateOf ||
    previous.anomalyDetails?.frequencyCount !== details.frequencyCount ||
    previous.anomalyDetails?.frequencyPeriod !== details.frequencyPeriod ||
    previous.anomalyDetails?.amountDeviation !== details.amountDeviation) return false;
  if (details.duplicateOf && context.patternIds.has(details.duplicateOf)) return false;
  if (types?.some(type => type === AnomalyType.HighAmount || type === AnomalyType.LowAmount) &&
    context.amountCategories.has(categoryKey(transaction))) return false;
  if (details.frequencyPeriod) {
    const duration = (details.frequencyPeriod === FrequencyPeriod.TwentyFourHours ? 1 : 7) * 24 * 60 * 60 * 1000;
    if (changedFrequencyWindow(context.frequencyTimes.get(extractMerchant(transaction.description)) ?? [],
      transaction.date.getTime(), duration)) return false;
  }
  return true;
}

function preservedDismissedAnomalyTypes(
  transaction: Transaction,
  types: NonNullable<Transaction['anomalyTypes']>,
  details: NonNullable<Transaction['anomalyDetails']>,
  context: ReturnType<typeof changedAnomalyContext>,
): NonNullable<Transaction['dismissedAnomalyTypes']> {
  const previous = context.before.get(transaction.id);
  if (!previous) return [];
  // Old saved rows may have only the transaction-wide dismissal. Retain each
  // surviving finding independently when another finding on the row changes.
  const previouslyDismissed = previous.anomalyDismissed
    ? previous.anomalyTypes ?? [] : previous.dismissedAnomalyTypes;
  if (!previouslyDismissed.length) return [];
  return types.filter(type => {
    if (!previouslyDismissed.includes(type) || !previous.anomalyTypes?.includes(type)) return false;
    if (type === AnomalyType.Duplicate) {
      return !context.patternIds.has(transaction.id) &&
        previous.anomalyDetails?.duplicateOf === details.duplicateOf &&
        !context.patternIds.has(details.duplicateOf ?? '');
    }
    if (type === AnomalyType.HighAmount || type === AnomalyType.LowAmount) {
      return previous.amount === transaction.amount && previous.category.id === transaction.category.id &&
        hasRole(previous, 'spend') === hasRole(transaction, 'spend') &&
        previous.anomalyDetails?.amountDeviation === details.amountDeviation &&
        !context.amountCategories.has(categoryKey(transaction));
    }
    if (!sameFrequencyMembership(previous, transaction)) return false;
    if (previous.anomalyDetails?.frequencyCount !== details.frequencyCount ||
      previous.anomalyDetails?.frequencyPeriod !== details.frequencyPeriod) return false;
    const duration = (details.frequencyPeriod === FrequencyPeriod.TwentyFourHours ? 1 : 7) * 24 * 60 * 60 * 1000;
    return !changedFrequencyWindow(context.frequencyTimes.get(extractMerchant(transaction.description)) ?? [],
      transaction.date.getTime(), duration);
  });
}

/** Recompute the ledger, retaining dismissals only for unchanged supporting facts. */
export function detectAnomalies(transactions: Transaction[], previousTransactions: Transaction[] = transactions): Transaction[] {
  const categoryStats = calculateCategoryStats(transactions);
  const indexes = buildIndexes(transactions);
  const changedContext = changedAnomalyContext(previousTransactions, transactions);

  return transactions.map((txn) => {
    const anomalies: AnomalyDetail[] = [];

    // Check for amount anomaly
    const amountAnomaly = detectAmountAnomaly(txn, categoryStats);
    if (amountAnomaly) anomalies.push(amountAnomaly);

    // Check for duplicate
    const duplicateAnomaly = detectDuplicate(txn, indexes);
    if (duplicateAnomaly) anomalies.push(duplicateAnomaly);

    // Check for frequency anomaly
    const frequencyAnomaly = detectFrequencyAnomaly(txn, indexes);
    if (frequencyAnomaly) anomalies.push(frequencyAnomaly);

    // An obsolete dismissal must not suppress a future, newly detected warning.
    if (anomalies.length === 0) {
      return txn.cloneWith({
        isAnomaly: undefined,
        anomalyTypes: undefined,
        anomalyDetails: undefined,
        anomalyDismissed: undefined,
        dismissedAnomalyTypes: [],
      });
    }

    // Build anomaly details
    const anomalyDetails: Transaction['anomalyDetails'] = {};
    const anomalyTypes = anomalies.map((a) => a.type as typeof AnomalyType[keyof typeof AnomalyType]);

    for (const a of anomalies) {
      if (a.amountDeviation !== undefined) {
        anomalyDetails.amountDeviation = a.amountDeviation;
      }
      if (a.duplicateOf !== undefined) {
        anomalyDetails.duplicateOf = a.duplicateOf;
      }
      if (a.frequencyCount !== undefined) {
        anomalyDetails.frequencyCount = a.frequencyCount;
        anomalyDetails.frequencyPeriod = a.frequencyPeriod;
      }
    }

    return txn.cloneWith({
      isAnomaly: true,
      anomalyTypes,
      anomalyDetails,
      anomalyDismissed: preserveAnomalyDismissal(txn, anomalyTypes, anomalyDetails, changedContext),
      dismissedAnomalyTypes: preservedDismissedAnomalyTypes(txn, anomalyTypes, anomalyDetails, changedContext),
    });
  });
}

