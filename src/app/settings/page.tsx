'use client';

import { useState, useEffect } from 'react';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { useBudgetStore } from '@/lib/store/budgetStore';
import { getBaseCurrencyLock, BASE_CURRENCY_LOCK_MESSAGE, BUDGET_CURRENCY_LOCK_MESSAGE, type BaseCurrencyLock } from '@/lib/store/baseCurrencyPolicy';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { selectVerifiedModel } from '@/lib/llm/serverConnection';
import { PROVIDERS, type LLMProvider } from '@/lib/llm/types';
import { clearAllUserData } from '@/lib/store/clearAllData';
import { debugError } from '@/lib/utils/debug';
import { usePersistHydrated } from '@/lib/store/usePersistHydrated';
import { useTransactionHydrationStatus } from '@/lib/store/transactionHydrationStatus';
import { resetApplicationData } from '@/lib/store/resetApplicationData';
import { useServerConnection } from '@/components/llm/useServerConnection';
import { RemoteServerWarningDialog } from '@/components/llm/RemoteServerWarningDialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import {
  Trash2,
  Loader2,
  CheckCircle2,
  XCircle,
  RefreshCw,
  Sparkles,
  Plug,
  Cpu,
  AlertTriangle,
} from 'lucide-react';

const currencyStorageKeys = new Set(['transaction-storage', 'credit-card-storage', 'budget-storage', 'review-session-v1']);

function budgetConfirmation(months: string[]) {
  if (months.length !== 1) return `Clear all ${months.length} saved monthly budgets?`;
  const month = new Date(`${months[0]}-01T00:00:00Z`);
  const label = month.toLocaleDateString('en', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  return `Clear the saved budget for ${label}?`;
}

export default function SettingsPage() {
  const isTransactionStoreHydrated = usePersistHydrated(useTransactionStore);
  const isSettingsStoreHydrated = usePersistHydrated(useSettingsStore);
  const isBudgetStoreHydrated = usePersistHydrated(useBudgetStore);
  const transactionStorageFailed = useTransactionHydrationStatus((state) => state.failed);
  const [resetError, setResetError] = useState<string | null>(null);

  const transactions = useTransactionStore((state) => state.transactions);
  const bankSummaryCount = useTransactionStore((state) => state.bankSummaries.length);
  const cardStatementCount = useCreditCardStore((state) => state.statements.length);
  const savedBudgetCount = useBudgetStore((state) => Object.keys(state.periods).length);
  const [currencyError, setCurrencyError] = useState<string | null>(null);
  const [currencyLock, setCurrencyLock] = useState<BaseCurrencyLock>('storage_unavailable');

  useEffect(() => {
    const refreshLock = () => setCurrencyLock(getBaseCurrencyLock());
    refreshLock();
    // A null key represents a complete storage clear. Ignore unrelated writes
    // so each chat update in another tab doesn't parse the entire ledger.
    const onStorage = ({ key }: StorageEvent) => {
      if (key === null || currencyStorageKeys.has(key)) refreshLock();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', refreshLock);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', refreshLock);
    };
  }, [transactions.length, bankSummaryCount, cardStatementCount, savedBudgetCount, isBudgetStoreHydrated]);

  // Currency settings
  const currency = useSettingsStore((state) => state.currency);
  const setCurrency = useSettingsStore((state) => state.setCurrency);
  const getAvailableCurrencies = useSettingsStore(
    (state) => state.getAvailableCurrencies
  );
  const availableCurrencies = getAvailableCurrencies();

  // LLM settings
  const llmProvider = useSettingsStore((state) => state.llmProvider);
  const llmServerUrl = useSettingsStore((state) => state.llmServerUrl);
  const llmModel = useSettingsStore((state) => state.llmModel);

  const connection = useServerConnection({ initialProvider: llmProvider, initialUrl: llmServerUrl, commitOnConnect: true });
  const { provider, url: urlInput, state: connectionStatus, models: modelInfos, catalog, isConnecting, error: connectionError } = connection;
  const models = modelInfos.map(model => model.id);

  // Test connection on mount with saved URL
  useEffect(() => {
    if (!isSettingsStoreHydrated) return;
    void connection.connectSaved();
    // Run once after persisted settings have loaded.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSettingsStoreHydrated]);

  const handleClearData = () => {
    if (!confirm(
      'Clear ALL data? This removes pending statement reviews, transactions, bank & credit card statements, budgets, merchant rules, recurring detections, insights, and chat history. This cannot be undone.'
    )) return;

    let message = 'All data cleared successfully!';
    try {
      clearAllUserData();
    } catch (error) {
      debugError({ file: 'app/settings/page.tsx', method: 'handleClearData' }, 'Unable to clear user data', error);
      message = 'Could not clear all data. Some data may remain. Try again.';
    } finally {
      setCurrencyLock(getBaseCurrencyLock());
    }
    alert(message);
  };

  const handleClearBudgets = () => {
    try {
      // Confirm the saved snapshot, which can differ from this tab's loaded budgets.
      const snapshot = localStorage.getItem('budget-storage');
      if (!snapshot || getBaseCurrencyLock() !== 'saved_budgets') return;
      const months = Object.keys(JSON.parse(snapshot).state.periods);
      if (!confirm(`${budgetConfirmation(months)} All saved budget amounts and allocations will be lost. Transactions and other saved data will remain. This cannot be undone.`)) return;
      if (localStorage.getItem('budget-storage') !== snapshot || getBaseCurrencyLock() !== 'saved_budgets') {
        alert('Saved data changed. No budgets were cleared. Check your data and try again.');
        return;
      }
      useBudgetStore.getState().clearAll();
      const lock = getBaseCurrencyLock();
      if (lock === 'saved_budgets') throw new Error('Saved budgets remain in browser storage.');
      alert(lock === 'unlocked'
        ? 'Saved budgets cleared. You can now change the base currency.'
        : 'Saved budgets cleared. The base currency is still locked. Reload Settings to check again.');
    } catch (error) {
      debugError({ file: 'app/settings/page.tsx', method: 'handleClearBudgets' }, 'Unable to clear saved budgets', error);
      alert('Could not clear saved budgets. The base currency remains locked. Try again.');
    } finally {
      setCurrencyLock(getBaseCurrencyLock());
    }
  };

  const handleResetApplication = () => {
    if (!confirm(
      'Delete all FinSight data and start again? This permanently removes saved transactions, bank and credit card statements, pending reviews, budgets, merchant rules, recurring detections, insights, chat history, AI connection settings, preferences, and onboarding progress. This cannot be undone.'
    )) return;

    setResetError(null);
    try {
      resetApplicationData();
      window.location.replace('/');
    } catch (error) {
      debugError({ file: 'app/settings/page.tsx', method: 'handleResetApplication' }, 'Unable to reset app data', error);
      setResetError('Could not delete all app data. Some data may already have been removed. Close other FinSight tabs and try again.');
    }
  };

  if (!isSettingsStoreHydrated || (!isTransactionStoreHydrated && !transactionStorageFailed)) {
    return <div className="flex-1 bg-background" aria-hidden="true" />;
  }

  if (transactionStorageFailed) {
    return (
      <main className="flex-1 overflow-y-auto bg-background">
        <div className="border-b border-border bg-card px-6 py-4">
          <h1 className="text-xl font-bold text-foreground">Settings</h1>
        </div>
        <div className="mx-auto max-w-2xl p-6">
          <Card role="alert">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <AlertTriangle className="h-5 w-5 text-destructive" aria-hidden="true" />
                Saved transaction data could not be loaded
              </CardTitle>
              <CardDescription>
                The app cannot read its saved transaction data. Your transactions and bank statement summaries are unavailable. The app cannot repair this data automatically.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <p className="text-sm text-foreground">
                You can delete all FinSight data and start again. This also deletes credit card statements, pending reviews, budgets, rules, insights, chat history, connection settings and preferences. You will need to set up the app and import your statements again.
              </p>
              <p className="text-sm text-muted-foreground">Close any other FinSight tabs before resetting, so they cannot save old data again.</p>
              {resetError && <p role="alert" className="text-sm text-destructive">{resetError}</p>}
              <Button variant="destructive" onClick={handleResetApplication}>
                <Trash2 className="mr-2 h-4 w-4" aria-hidden="true" />
                Delete all data and start again
              </Button>
            </CardContent>
          </Card>
        </div>
      </main>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto">
      {/* Page Header */}
      <div className="border-b border-border bg-card">
        <div className="px-6 py-4">
          <h1 className="text-xl font-bold text-foreground">Settings</h1>
          <p className="text-sm text-muted-foreground">
            Manage AI connection, preferences, and data
          </p>
        </div>
      </div>

      <div className="p-6 max-w-2xl space-y-6">
        {/* ─── AI Connection ─── */}
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Sparkles className="w-5 h-5 text-primary" />
                <CardTitle>AI Connection</CardTitle>
              </div>
              {connectionStatus === 'connected' && (
                <Badge className="bg-green-100 text-green-800 border-green-300">
                  <CheckCircle2 className="w-3 h-3 mr-1" />
                  Connected
                </Badge>
              )}
              {connection.unreachable && (
                <Badge variant="destructive">
                  <XCircle className="w-3 h-3 mr-1" />
                  Disconnected
                </Badge>
              )}
            </div>
            <CardDescription>
              Connect to {PROVIDERS[provider ?? llmProvider].name} — local or remote.
            </CardDescription>
          </CardHeader>

          <CardContent className="space-y-5">
            {/* Provider selector */}
            <div className="space-y-2">
              <Label htmlFor="provider-select">LLM Provider</Label>
              <Select
                value={provider ?? llmProvider}
                onValueChange={(v) => {
                  connection.setProvider(v as LLMProvider);
                }}
              >
                <SelectTrigger id="provider-select">
                  <SelectValue placeholder="Choose a provider…" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="ollama">
                    <div className="flex items-center gap-2">
                      <Cpu className="w-4 h-4" />
                      Ollama
                    </div>
                  </SelectItem>
                  <SelectItem value="lmstudio">
                    <div className="flex items-center gap-2">
                      <Sparkles className="w-4 h-4" />
                      LM Studio
                    </div>
                  </SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {(provider ?? llmProvider) === 'ollama'
                  ? 'Ollama uses its native API at /api/* endpoints.'
                  : 'LM Studio uses an OpenAI-compatible API at /v1/* endpoints.'}
              </p>
            </div>

            <Separator />

            {/* Server URL */}
            <div className="space-y-2">
              <Label htmlFor="llm-url">Server URL</Label>
              <div className="flex gap-2">
                <Input
                  id="llm-url"
                  placeholder={PROVIDERS[provider ?? llmProvider].defaultUrl}
                  value={urlInput}
                  onChange={(e) => connection.setUrl(e.target.value)}
                  className="font-mono text-sm"
                />
                <Button
                  onClick={() => void connection.connect()}
                  disabled={isConnecting || !urlInput.trim()}
                >
                  {isConnecting ? (
                    <Loader2 className="w-4 h-4 animate-spin mr-2" />
                  ) : (
                    <Plug className="w-4 h-4 mr-2" />
                  )}
                  Connect
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                Default: <code>{PROVIDERS[provider ?? llmProvider].defaultUrl}</code>.
                Change if {PROVIDERS[provider ?? llmProvider].name} runs on another port or machine.
              </p>
              {connectionError && <p role="alert" className="text-sm text-destructive">{connectionError}</p>}
            </div>

            <Separator />

            {/* Model selector */}
            <div className="space-y-2">
              {models.length > 0 && <Label htmlFor="model-select">Model</Label>}
              {models.length > 0 ? (
                  <Select
                    value={llmModel || ''}
                    onValueChange={(v) => {
                      if (!catalog) return;
                      selectVerifiedModel(catalog, v);
                    }}
                  >
                    <SelectTrigger id="model-select">
                      <SelectValue placeholder="Choose a model…" />
                    </SelectTrigger>
                    <SelectContent>
                      {models.map((m) => (
                        <SelectItem key={m} value={m}>
                          {m}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
              ) : connectionStatus === 'idle' || isConnecting ? (
                <p className="text-sm text-muted-foreground" role="status">
                  {isConnecting ? 'Checking for available models…' : 'Connect to see the available models.'}
                </p>
              ) : null}
              {models.length > 0 && (
                <p className="text-xs text-muted-foreground">
                  Model choice affects speed and accuracy. Check extracted transactions against your statement before saving.
                </p>
              )}
            </div>

            {/* Refresh models */}
            {connectionStatus === 'connected' && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => void connection.connect()}
                disabled={isConnecting}
              >
                <RefreshCw className="w-3 h-3 mr-2" />
                Refresh models
              </Button>
            )}

            {/* Quick-start tips */}
            {connection.unreachable && (
              <div className="rounded-md bg-muted p-4 text-sm space-y-2">
                <p className="font-medium">Quick Start</p>
                {(provider ?? llmProvider) === 'ollama' ? (
                  <ol className="list-decimal list-inside space-y-1 text-muted-foreground">
                    <li>
                      Install Ollama →{' '}
                      <a
                        href="https://ollama.com"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="underline text-primary"
                      >
                        ollama.com
                      </a>
                    </li>
                    <li>
                      Start the server: <code>ollama serve</code>
                    </li>
                    <li>
                      Pull any model: <code>ollama pull llama3.2</code>
                    </li>
                    <li>Click &quot;Connect&quot; above</li>
                  </ol>
                ) : (
                  <ol className="list-decimal list-inside space-y-1 text-muted-foreground">
                    <li>
                      Install LM Studio →{' '}
                      <a
                        href="https://lmstudio.ai"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="underline text-primary"
                      >
                        lmstudio.ai
                      </a>
                    </li>
                    <li>Open LM Studio and download a model</li>
                    <li>
                      Start the local server: <code>Developer → Start Server</code> (port 1234)
                    </li>
                    <li>Enable CORS: <code>Settings → Developer → Enable CORS</code></li>
                    <li>Click &quot;Connect&quot; above</li>
                  </ol>
                )}
              </div>
            )}
          </CardContent>
        </Card>

        {/* ─── Currency ─── */}
        <Card>
          <CardHeader>
            <CardTitle>Base currency</CardTitle>
            <CardDescription>
              Used when an imported statement does not identify its currency. Amounts are not converted.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              <Label htmlFor="currency">Currency</Label>
              <Select
                value={currency.code}
                disabled={currencyLock !== 'unlocked' || !isSettingsStoreHydrated || !isTransactionStoreHydrated || !isBudgetStoreHydrated}
                onValueChange={(code) => {
                  const sel = availableCurrencies.find((c) => c.code === code);
                  if (!sel) return;
                  setCurrencyError(null);
                  try {
                    if (!setCurrency(sel)) setCurrencyLock(getBaseCurrencyLock());
                  } catch {
                    setCurrencyError('Couldn’t save the new base currency. Your previous currency is still in use.');
                  }
                }}
              >
                <SelectTrigger id="currency" aria-describedby="base-currency-explanation">
                  <SelectValue>
                    {currency.symbol} {currency.name}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {availableCurrencies.map((c) => (
                    <SelectItem key={c.code} value={c.code}>
                      {c.symbol} {c.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {currencyError && <p role="alert" className="text-sm text-destructive">{currencyError}</p>}
              <p id="base-currency-explanation" className="text-sm text-muted-foreground" aria-live="polite">
                {currencyLock === 'imported_data' ? BASE_CURRENCY_LOCK_MESSAGE :
                  currencyLock === 'saved_budgets' ? BUDGET_CURRENCY_LOCK_MESSAGE :
                  currencyLock === 'storage_unavailable' ? 'Currency changes are unavailable until saved data can be checked.' :
                    'Choose your base currency before importing statements. Recorded statement currencies remain unchanged.'}
              </p>
              {currencyLock === 'saved_budgets' && isBudgetStoreHydrated && (
                <Button type="button" variant="outline" onClick={handleClearBudgets}>
                  Clear saved budgets
                </Button>
              )}
            </div>
          </CardContent>
        </Card>

        {/* ─── Data Management ─── */}
        <Card>
          <CardHeader>
            <CardTitle>Data Management</CardTitle>
            <CardDescription>Manage your transaction data</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center justify-between p-4 bg-muted/50 rounded-lg">
              <div>
                <p className="font-medium">Transactions Loaded</p>
                <p className="text-sm text-muted-foreground">
                  {transactions.length} transactions in storage
                </p>
              </div>
            </div>

            <Button
              variant="destructive"
              onClick={handleClearData}
              className="w-full"
            >
              <Trash2 className="w-4 h-4 mr-2" />
              Clear All Data
            </Button>

            <p className="text-xs text-muted-foreground">
              Data is stored locally in your browser (unencrypted).
              Clearing removes pending statement reviews, transactions, bank &amp; credit card statements, budgets,
              merchant rules, recurring detections, insights, and chat history. Your AI
              connection, currency, and category settings are kept.
              For your privacy, clear data before using on shared computers.
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Remote URL Warning Dialog */}
      <RemoteServerWarningDialog server={connection.pendingServer} remember={connection.rememberRemote}
        onRememberChange={connection.setRememberRemote} onConfirm={connection.confirmRemote} onCancel={connection.cancelRemote} />
    </div>
  );
}
