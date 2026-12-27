import { create } from "zustand";
import { persist } from "zustand/middleware";
import { Currency, Settings } from "@/types";
import { LLMProvider, PROVIDERS } from "@/lib/llm/types";
import { debugWarn } from '@/lib/utils/debug';
import validator from 'validator';
import { CURRENCY_DB, getCurrencyByCode } from '@/lib/parsers/currencyDetector';
import { getBaseCurrencyLock } from './baseCurrencyPolicy';

/* ============================================================
   URL Validation for LLM Server Connections (Ollama, LM Studio)
   
   Note: These tools may not support authentication.
   This validation warns users when connecting to remote hosts
   to prevent accidental connections to the wrong server.
   ============================================================ */

export interface URLValidationResult {
  valid: boolean;
  sanitized: string;
  error?: string;
  warning?: string;
  isRemote: boolean;
}

export function validateLlmServerUrl(inputUrl: string): URLValidationResult {
  try {
    const entered = inputUrl.trim();
    // Check for a missing host before trimming trailing slashes. Otherwise
    // "http://" becomes "http:" and can be mistaken for a hostname.
    if (/^https?:\/*$/i.test(entered)) {
      return { valid: false, sanitized: '', error: 'Invalid URL format', isRemote: false };
    }
    let url = entered.replace(/\/+$/, '');

    // If input has an explicit scheme, it must be http or https
    if (validator.isURL(url, { require_protocol: true, protocols: ['http', 'https'], require_tld: false, allow_underscores: true })) {
      // Valid http/https URL — proceed with parsing
    } else if (/^https?:\/\//i.test(url)) {
      // Starts with http(s):// but failed validator — malformed URL
      return { valid: false, sanitized: '', error: 'Invalid URL format', isRemote: false };
    } else {
      // No http/https scheme — reject explicit non-http schemes before prepending.
      // URI schemes have :// (ftp://) or non-digit content after : (javascript:).
      // host:port has digits after : (localhost:11434) — not a scheme.
      const colonIdx = url.indexOf(':');
      if (colonIdx > 0 && /^[a-zA-Z]/.test(url)) {
        const afterColon = url.slice(colonIdx + 1);
        if (afterColon.startsWith('//') || (afterColon.length > 0 && !/^\d/.test(afterColon))) {
          return { valid: false, sanitized: '', error: 'Only HTTP and HTTPS protocols are allowed', isRemote: false };
        }
      }
      url = 'http://' + url;
    }

    const parsed = new URL(url);

    const hostname = parsed.hostname.toLowerCase();

    // Check if this is a local/loopback connection
    const isLocal = 
      hostname === 'localhost' || 
      hostname === '[::1]' || 
      // A DNS name such as 127.example.com is remote, even though it has this prefix.
      (hostname.startsWith('127.') && validator.isIP(hostname, 4)) ||
      hostname === '0.0.0.0';

    // Warn for non-localhost connections
    let warning: string | undefined;
    if (!isLocal) {
      warning = 
        `Connecting to remote host (${hostname}). ` +
        `Ensure you trust this server - your financial data will be sent to it. ` +
        `If your LLM server requires authentication, configure it in the server settings.`;
    }

    return { 
      valid: true, 
      sanitized: url,
      warning,
      isRemote: !isLocal,
    };
  } catch {
    return { 
      valid: false, 
      sanitized: '', 
      error: 'Invalid URL format',
      isRemote: false,
    };
  }
}

/**
 * Get confirmed remote URLs from localStorage
 * These are URLs the user has explicitly confirmed they trust
 */
export function getConfirmedRemoteUrls(): Set<string> {
  try {
    const stored = localStorage.getItem('confirmedRemoteLlmUrls');
    if (!stored) return new Set();
    const urls = JSON.parse(stored) as string[];
    return new Set(urls);
  } catch {
    return new Set();
  }
}

/**
 * Add a URL to the confirmed remote URLs list
 */
export function confirmRemoteUrl(url: string): void {
  try {
    const confirmed = getConfirmedRemoteUrls();
    confirmed.add(url);
    localStorage.setItem('confirmedRemoteLlmUrls', JSON.stringify([...confirmed]));
  } catch {
    // localStorage might be unavailable or full
    debugWarn({ file: 'lib/store/settingsStore.ts', method: 'confirmRemoteUrl' }, 'SettingsStore', 'Could not save confirmed remote URL');
  }
}

/**
 * Check if a URL has been confirmed by the user
 */
export function isRemoteUrlConfirmed(url: string): boolean {
  const confirmed = getConfirmedRemoteUrls();
  return confirmed.has(url);
}

// Store only display fields in user settings, never parsing metadata.
const availableCurrencies: Currency[] = CURRENCY_DB.map(({ code, symbol, name }) => ({ code, symbol, name }));

import type { BudgetProfile } from '@/lib/llm/contextWindow';

type RuntimeSelection = { provider: LLMProvider; baseUrl: string; model: string | null };

export function normalizeLlmBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export function getLlmRuntime(settings: Pick<SettingsStore, 'llmProvider' | 'llmServerUrl' | 'llmModel'>): RuntimeSelection {
  return { provider: settings.llmProvider, baseUrl: settings.llmServerUrl, model: settings.llmModel };
}

export function sameLlmRuntime(a: RuntimeSelection, b: RuntimeSelection): boolean {
  return a.provider === b.provider && a.model === b.model
    && normalizeLlmBaseUrl(a.baseUrl) === normalizeLlmBaseUrl(b.baseUrl);
}

interface SettingsStore extends Settings {
  // LLM settings
  llmProvider: LLMProvider;
  llmServerUrl: string; // Active LLM server URL (auto-switches on provider change)
  llmModel: string | null;
  llmModelContextLength: number | null;
  tokenBudgetProfiles: Record<string, BudgetProfile>;
  setTokenBudgetProfile: (key: string, profile: BudgetProfile) => void;

  setCurrency: (currency: Currency) => boolean;
  setDateFormat: (format: string) => void;
  setTheme: (theme: "light" | "dark") => void;
  getAvailableCurrencies: () => Currency[];
  setLLMProvider: (provider: LLMProvider) => void;
  setLLMServerUrl: (url: string) => void;
  setLLMModel: (model: string | null) => void;
  activateLLMRuntime: (runtime: RuntimeSelection, contextLength: number | null) => void;
  setModelContextLength: (length: number | null, runtime: RuntimeSelection) => void;
}

export const useSettingsStore = create<SettingsStore>()(
  persist(
    (set, get) => ({
      currency: getCurrencyByCode('INR')!,
      dateFormat: "auto",
      theme: "light",

      // LLM defaults
      llmProvider: "ollama",
      llmServerUrl: PROVIDERS.ollama.defaultUrl,
      llmModel: null,
      llmModelContextLength: null,
      tokenBudgetProfiles: {},
      setTokenBudgetProfile: (key, profile) => set(state => ({ tokenBudgetProfiles: { ...state.tokenBudgetProfiles, [key]: profile } })),

      setCurrency: (currency) => {
        if (currency.code === get().currency.code) return true;
        if (getBaseCurrencyLock() !== 'unlocked') return false;
        const previous = get().currency;
        try {
          set({ currency });
        } catch (error) {
          // Persist publishes the new preference before writing it. A second
          // rejected write still restores the currency used by the running app.
          try { set({ currency: previous }); } catch { /* Report the original error. */ }
          throw error;
        }
        return true;
      },
      setDateFormat: (format) => set({ dateFormat: format }),
      setTheme: (theme) => set({ theme }),
      getAvailableCurrencies: () => availableCurrencies,
      setLLMProvider: (provider) => set((state) => {
        // Re-affirming the same provider must be a no-op. Radix Select fires onValueChange on
        // re-select (no dedup), so without this guard re-picking the current provider would
        // silently wipe a custom server URL and the selected model.
        if (state.llmProvider === provider) return {};
        return {
          llmProvider: provider,
          llmServerUrl: PROVIDERS[provider].defaultUrl, // Auto-switch URL to provider default
          llmModel: null, // Clear model selection when switching providers
          llmModelContextLength: null,
        };
      }),
      setLLMServerUrl: (url) => {
        const result = validateLlmServerUrl(url);
        const nextUrl = result.valid ? result.sanitized : url;
        set(state => ({
          llmServerUrl: nextUrl,
          llmModelContextLength: normalizeLlmBaseUrl(state.llmServerUrl) === normalizeLlmBaseUrl(nextUrl)
            ? state.llmModelContextLength : null,
        }));
      },
      setLLMModel: (model) => set((state) => {
        // Re-affirming the same model id must be a no-op. Callers like AIConnectionBar's connect
        // handler re-select the current model on every connection check; an unconditional clear
        // there would wipe llmModelContextLength (re-fetched on the next connection).
        if (state.llmModel === model) return {};
        return {
          llmModel: model,
          llmModelContextLength: null,
        };
      }),
      activateLLMRuntime: (runtime, contextLength) => set({
        llmProvider: runtime.provider,
        llmServerUrl: runtime.baseUrl,
        llmModel: runtime.model,
        llmModelContextLength: runtime.model && contextLength !== null
          && Number.isSafeInteger(contextLength) && contextLength > 0 ? contextLength : null,
      }),
      setModelContextLength: (length, runtime) => set(state => {
        if (!sameLlmRuntime(runtime, getLlmRuntime(state))) return state;
        const contextLength = runtime.model && length !== null && Number.isSafeInteger(length) && length > 0
          ? length : null;
        return { llmModelContextLength: contextLength };
      }),
    }),
    {
      name: "settings-storage",
      migrate: (persisted) => {
        const state = persisted as Record<string, unknown>;
        // v0 → v1: added llmProvider
        if (!state.llmProvider) {
          state.llmProvider = "ollama";
        }
        // Older limits could have been written for a different runtime.
        state.llmModelContextLength = null;
        // Retired probe data is not used by request-based token budgeting.
        delete state.calibrationByModel;
        delete state.llmModelInputCharsPerToken;
        delete state.llmModelOutputTokensPerInputLine;
        return state as unknown as SettingsStore;
      },
      version: 6,
    },
  ),
);

