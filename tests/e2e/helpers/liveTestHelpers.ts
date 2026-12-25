import { test } from '@playwright/test';
import { waitForUploadCompletion } from '@tests/e2e/helpers/e2eHelpers';
import { DEFAULT_CATEGORIES } from '@/lib/categorization/categories';
import * as path from 'path';
import * as fs from 'fs';
import { readStoredRecords, readStoredReview, type StorageReadOptions } from '../../utils/financialAssertions';
export type { ReviewSession } from '../../utils/financialAssertions';
import type { ReviewSession } from '../../utils/financialAssertions';

// Load .env.test.live at import time so env vars are available without manual exports
const envPath = path.resolve(__dirname, '../../../.env.test.live');
if (fs.existsSync(envPath)) {
  const content = fs.readFileSync(envPath, 'utf-8');
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
    if (!process.env[key]) process.env[key] = val;
  }
}

const LIVE_LLM_URL = process.env.LIVE_LLM_URL;
const LIVE_LLM_MODEL = process.env.LIVE_LLM_MODEL || 'qwen/qwen3-4b-2507';
const CC_PDF_PASSWORD = process.env.CC_PDF_PASSWORD || undefined;

export const FIXTURES_DIR = path.resolve(__dirname, '../../fixtures');

// Derived from the production registry so it can never drift from it. Previously this
// was a hand-maintained copy of the registry IDs, which silently broke live e2e when a
// category was added to the registry without updating this list (exactly how
// cc_bill_payment and loans broke the live suite). The categoryListSync unit test that
// guarded the drift is now redundant (registry ⊆ itself is always true).
export const VALID_CATEGORIES = new Set(DEFAULT_CATEGORIES.map(category => category.id));

export const VALID_CATEGORY_SOURCES = new Set([
  'ai', 'rule', 'keyword', 'manual',
]);

export interface LiveLLMConfig {
  url: string;
  model: string;
  ccPassword?: string;
}

export function getLiveLLMConfig(): LiveLLMConfig {
  return {
    url: LIVE_LLM_URL || '',
    model: LIVE_LLM_MODEL,
    ccPassword: CC_PDF_PASSWORD,
  };
}

export function skipIfNoLiveLLM(): void {
  test.skip(!LIVE_LLM_URL, 'LIVE_LLM_URL not set — skipping real LLM tests');
}

export async function seedLiveLLMSettings(
  context: import('@playwright/test').BrowserContext,
  overrides?: { url?: string; model?: string },
): Promise<void> {
  const config = getLiveLLMConfig();
  await context.addInitScript(
    ({ url, model }) => {
      window.localStorage.setItem(
        'onboarding-storage',
        JSON.stringify({ state: { hasCompletedOnboarding: true }, version: 1 }),
      );
      window.localStorage.setItem(
        'settings-storage',
        JSON.stringify({
          state: { llmProvider: 'lmstudio', llmServerUrl: url, llmModel: model },
          version: 1,
        }),
      );
    },
    { url: overrides?.url ?? config.url, model: overrides?.model ?? config.model },
  );
}

export async function getReviewSession(
  page: import('@playwright/test').Page,
  options: StorageReadOptions = {},
): Promise<ReviewSession | null> {
  await page.waitForLoadState('domcontentloaded');
  const raw = await page.evaluate(() => window.sessionStorage.getItem('review-session-v1'));
  return readStoredReview(raw, options);
}

/**
 * Adds the reported upload outcome when waiting for Review fails.
 */
export async function waitForUploadOrFailure(
  page: import('@playwright/test').Page,
  timeout: number,
): Promise<void> {
  const blockingOutcomes = [
    'File check failed', 'File extraction failed', 'File processing cancelled',
    'PDF password required', 'PDF password rejected; retry available', 'PDF password attempts exhausted',
    'Statement type selection required',
  ];
  let uploadOutcome: string | undefined;
  const handler = (msg: import('@playwright/test').ConsoleMessage) => {
    const text = msg.text();
    if (text.includes('[components/upload/FileProcessor.tsx:')) {
      uploadOutcome = blockingOutcomes.find(outcome => text.includes(outcome)) ?? uploadOutcome;
    }
  };
  page.on('console', handler);

  try {
    await waitForUploadCompletion(page, timeout);
  } catch (err) {
    if (uploadOutcome) {
      throw new Error(`Upload did not open Review. Last reported outcome: ${uploadOutcome}.`);
    }
    throw err;
  } finally {
    page.off('console', handler);
  }
}

export function setupConsoleCapture(page: import('@playwright/test').Page): string[] {
  const consoleLogs: string[] = [];
  page.on('console', (msg) => {
    const prefix = msg.type() === 'error' ? 'ERR' : msg.type() === 'warning' ? 'WRN' : 'LOG';
    consoleLogs.push(`[${prefix}] ${msg.text()}`);
  });
  page.on('pageerror', (err) => {
    consoleLogs.push(`[PAGE_ERROR] ${err.message}\n${err.stack}`);
  });
  page.on('requestfailed', (request) => {
    consoleLogs.push(
      `[REQUEST_FAILED] ${request.method()} ${request.url()} -- ${request.failure()?.errorText}`,
    );
  });
  page.on('response', async (response) => {
    if (response.status() >= 400 && response.url().includes('/v1/')) {
      try {
        const body = await response.text();
        consoleLogs.push(
          `[HTTP_${response.status()}] ${response.url()}\n  Body: ${body.slice(0, 2000)}`,
        );
      } catch {
        consoleLogs.push(`[HTTP_${response.status()}] ${response.url()} -- could not read body`);
      }
    }
  });
  return consoleLogs;
}

export function dumpLogsOnFailure(consoleLogs: string[], err: unknown, label: string): never {
  const logPath = path.join(FIXTURES_DIR, '..', `${label}-pipeline-debug.log`);
  fs.writeFileSync(logPath, consoleLogs.join('\n'));
  throw new Error(
    `${label} pipeline stalled. Logs written to ${logPath}\n\nLast 20 logs:\n${consoleLogs.slice(-20).join('\n')}\n\n${err}`,
  );
}

/**
 * Seeds transactions into localStorage via context.addInitScript.
 * Must be called BEFORE page.goto() so data is available when Zustand hydrates.
 */
export async function seedTransactions(
  context: import('@playwright/test').BrowserContext,
  transactions: Array<Record<string, unknown>>,
): Promise<void> {
  await context.addInitScript(
    (txns) => {
      window.localStorage.setItem(
        'transaction-storage',
        JSON.stringify({ state: { transactions: txns }, version: 0 }),
      );
    },
    transactions,
  );
}

/** Reads transactions from localStorage (post-review saved state). */
export async function getTransactionsFromStore(
  page: import('@playwright/test').Page,
  options: StorageReadOptions = {},
): Promise<Array<Record<string, unknown>>> {
  const raw = await page.evaluate(() => window.localStorage.getItem('transaction-storage'));
  return readStoredRecords(raw, 'transaction-storage', ['state', 'transactions'], options);
}

/** Reads merchant rules from localStorage (Zustand persist envelope). */
export async function getMerchantRules(
  page: import('@playwright/test').Page,
  options: StorageReadOptions = {},
): Promise<Array<Record<string, unknown>>> {
  const raw = await page.evaluate(() => window.localStorage.getItem('merchant-rule-storage'));
  return readStoredRecords(raw, 'merchant-rule-storage', ['state', 'rules'], options);
}

/** Timing helper for logging test step durations. */
export function elapsedSince(start: number): string {
  return `${((Date.now() - start) / 1000).toFixed(1)}s`;
}
