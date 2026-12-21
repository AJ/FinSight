import { create } from 'zustand';
import { OutputLimitError } from '@/lib/llm/client';
import type { Insight } from '@/lib/insights/types';
import type { InsightEvidence, InsightScope } from '@/lib/insights/evidence';
import { generateEvidenceInsights } from '@/lib/insights/browserGenerator';
import { debugLog } from '@/lib/utils/debug';

export const INSIGHTS_DEADLINE_MS = 5 * 60 * 1000;
const RETAINED_CARD_PERIODS = 24;
const INSIGHTS_STORAGE_KEY = 'insights-storage';
const SAVE_FAILURE_MESSAGE = 'Could not save insights in this browser. Check that browser storage is available and try again.';

export interface SavedInsightsResult {
  version: 1;
  identity: string;
  generatedAt: string;
  insights: Insight[];
  evidence: InsightEvidence;
  rejected: number;
}

interface ActiveInsightsRequest {
  scope: InsightScope;
  identity: string;
  start: string;
  end: string;
  controller: AbortController;
}

type InsightsGenerationInput = Omit<Parameters<typeof generateEvidenceInsights>[0], 'signal'>;

interface SavedInsights {
  results: Partial<Record<InsightScope, SavedInsightsResult>>;
  earlierCardResults: Record<string, SavedInsightsResult>;
}

interface InsightsStore extends SavedInsights {
  lastViewedCardPeriod: string | null;
  rememberCardPeriod: (period: string) => void;
  activeRequest: ActiveInsightsRequest | null;
  errors: Partial<Record<InsightScope, { identity: string; message: string } | null>>;
  generate: (input: InsightsGenerationInput) => Promise<void>;
  cancelGeneration: () => void;
  clear: () => void;
}

export function insightPeriodKey({ start, end }: Pick<InsightEvidence, 'start' | 'end'>): string {
  return `${start}:${end}`;
}

function readSavedInsights(): Partial<SavedInsights> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(INSIGHTS_STORAGE_KEY);
    if (!raw) return {};
    const stored = JSON.parse(raw) as { version?: number; state?: Partial<SavedInsights> } | null;
    if (!stored || (typeof stored.version === 'number' && stored.version !== 0)) return {};
    return {
      results: stored.state?.results ?? {},
      earlierCardResults: stored.state?.earlierCardResults ?? {},
    };
  } catch {
    // The request controls must remain usable when storage is unavailable or corrupt.
    return {};
  }
}

export const useInsightsStore = create<InsightsStore>((set, get) => ({
  results: {},
  earlierCardResults: {},
  lastViewedCardPeriod: null,
  rememberCardPeriod: period => {
    if (get().lastViewedCardPeriod !== period) set({ lastViewedCardPeriod: period });
  },
  activeRequest: null,
  errors: {},
  generate: async (input) => {
    if (get().activeRequest || input.evidence.monetaryIssue) return;
    const { evidence } = input;
    const { scope, identity } = evidence;
    const setError = (message: string) => set(state => ({
      errors: { ...state.errors, [scope]: { identity, message } },
    }));
    if (!input.model?.trim()) {
      setError('Please select an AI model in Settings first.');
      return;
    }
    if (evidence.observedRows === 0) {
      setError('No transactions to analyze.');
      return;
    }

    const request = { scope, identity, start: evidence.start, end: evidence.end, controller: new AbortController() };
    const { signal } = request.controller;
    let finishOnAbort!: () => void;
    const aborted = new Promise<undefined>(resolve => { finishOnAbort = () => resolve(undefined); });
    signal.addEventListener('abort', finishOnAbort, { once: true });
    set(state => ({ activeRequest: request, errors: { ...state.errors, [scope]: null } }));
    const canPublish = () => get().activeRequest === request && !signal.aborted;
    const deadline = setTimeout(() => {
      if (!canPublish()) return;
      request.controller.abort();
      set(state => ({
        activeRequest: null,
        errors: { ...state.errors, [scope]: { identity, message: 'Insights generation timed out. Try again.' } },
      }));
    }, INSIGHTS_DEADLINE_MS);
    try {
      const response = await Promise.race([generateEvidenceInsights({ ...input, signal }), aborted]);
      if (!response || !canPublish()) return;
      const result: SavedInsightsResult = {
        version: 1, identity, generatedAt: new Date().toISOString(), evidence, ...response,
      };
      const state = get();
      const results = { ...state.results, [scope]: result };
      let earlierCardResults = state.earlierCardResults;
      if (scope === 'credit_card') {
        const earlier = { ...earlierCardResults };
        const nextPeriod = insightPeriodKey(evidence);
        const previous = state.results.credit_card;
        if (previous) {
          const previousPeriod = insightPeriodKey(previous.evidence);
          if (previousPeriod !== nextPeriod) {
            delete earlier[previousPeriod];
            earlier[previousPeriod] = previous;
          }
        }
        delete earlier[nextPeriod];
        earlierCardResults = Object.fromEntries(Object.entries(earlier).slice(-(RETAINED_CARD_PERIODS - 1)));
      }

      const saved = { results, earlierCardResults };
      try {
        // Keep the existing Zustand storage envelope for results saved before this change.
        // Publish only after the browser accepts the new snapshot.
        window.localStorage.setItem(INSIGHTS_STORAGE_KEY, JSON.stringify({ state: saved, version: 0 }));
      } catch (error) {
        debugLog({ file: 'lib/store/insightsStore.ts', method: 'generate', sensitive: true },
          'Could not save insights', error);
        setError(SAVE_FAILURE_MESSAGE);
        return;
      }
      set(saved);
    } catch (error) {
      if (!canPublish()) return;
      debugLog({ file: 'lib/store/insightsStore.ts', method: 'generate', sensitive: true },
        'Error generating insights', error);
      if (error instanceof OutputLimitError) {
        const { results, earlierCardResults } = get();
        const retained = [results[scope], scope === 'credit_card' ? earlierCardResults[insightPeriodKey(evidence)] : undefined]
          .some(saved => saved?.identity === identity && saved.insights.length > 0);
        setError('The model reached its output limit before finishing the insights. ' +
          (retained ? 'Your previous insights have been retained. ' : '') +
          'Try a larger context window or a different model.');
      } else {
        setError(error instanceof Error ? error.message : 'Failed to generate insights. Check your AI connection.');
      }
    } finally {
      clearTimeout(deadline);
      signal.removeEventListener('abort', finishOnAbort);
      if (get().activeRequest === request) set({ activeRequest: null });
    }
  },
  cancelGeneration: () => {
    const request = get().activeRequest;
    if (!request) return;
    request.controller.abort();
    set({ activeRequest: null });
  },
  clear: () => {
    get().cancelGeneration();
    // Let Clear Data report a failed removal and retain the snapshot still on disk.
    if (typeof window !== 'undefined') window.localStorage.removeItem(INSIGHTS_STORAGE_KEY);
    set({ results: {}, earlierCardResults: {}, lastViewedCardPeriod: null, errors: {} });
  },
}));

// Restore after creation so server and browser hydration share an empty initial snapshot.
useInsightsStore.setState(readSavedInsights());
