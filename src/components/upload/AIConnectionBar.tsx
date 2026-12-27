'use client';

import { useState, useEffect, type ReactNode } from 'react';
import { normalizeLlmBaseUrl, useSettingsStore } from '@/lib/store/settingsStore';
import { selectVerifiedModel } from '@/lib/llm/serverConnection';
import { PROVIDERS } from '@/lib/llm/types';
import { useServerConnection } from '@/components/llm/useServerConnection';
import { RemoteServerWarningDialog } from '@/components/llm/RemoteServerWarningDialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Loader2,
  CheckCircle2,
  XCircle,
  Plug,
  Sparkles,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';

interface AIConnectionBarProps {
  children: ReactNode;
  /** Disable the entire bar (during processing) */
  disabled?: boolean;
}

export function AIConnectionBar({ children, disabled = false }: AIConnectionBarProps) {
  const llmProvider = useSettingsStore((s) => s.llmProvider);
  const llmServerUrl = useSettingsStore((s) => s.llmServerUrl);
  const llmModel = useSettingsStore((s) => s.llmModel);

  const connection = useServerConnection({ initialProvider: llmProvider, initialUrl: llmServerUrl, commitOnConnect: true });
  const { provider, url: urlInput, state: status, catalog, isConnecting, error: connectionError } = connection;
  const models = connection.models.map(model => model.id);
  const [expanded, setExpanded] = useState(false);

  // All supported file types can invoke the model, including classification
  // after spreadsheet parsing. Resolve the destination before accepting a file.
  const differentServer = provider !== llmProvider
    || normalizeLlmBaseUrl(urlInput) !== normalizeLlmBaseUrl(llmServerUrl);

  const handleModelChange = (model: string) => {
    if (!disabled && catalog) selectVerifiedModel(catalog, model);
  };

  // Auto-connect on mount
  useEffect(() => {
    void connection.connectSaved();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Connected: compact bar ──
  if (status === 'connected' && !expanded && !differentServer && !connectionError) {
    return (
      <>
        <div className="flex items-center justify-center gap-2 flex-wrap">
          <Badge className="gap-1.5 px-3 py-1.5 text-xs bg-green-50 text-green-700 border-green-200">
            <CheckCircle2 className="w-3 h-3" />
            AI Connected
          </Badge>

          {models.length > 0 && (
            <Select
              value={llmModel || ''}
              onValueChange={handleModelChange}
              disabled={disabled}
            >
              <SelectTrigger aria-label="Model" className="w-auto h-8 text-xs gap-1.5 px-3">
                <Sparkles className="w-3 h-3 shrink-0" />
                <SelectValue placeholder="Select model" />
              </SelectTrigger>
              <SelectContent>
                {models.map((m) => (
                  <SelectItem key={m} value={m}>
                    {m}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}

          <Button
            variant="ghost"
            size="sm"
            className="h-8 px-2"
            aria-label="Show AI connection settings"
            onClick={() => setExpanded(true)}
          >
            <ChevronDown className="w-3 h-3" />
          </Button>
        </div>
        {children}
      </>
    );
  }

  // ── Expanded / disconnected: full bar ──
  return (
    <>
      <div className="rounded-lg border bg-card p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Sparkles className="w-4 h-4 text-primary" />
            AI Connection
          </div>
          <div className="flex items-center gap-2">
            {status === 'connected' && (
              <Badge className="bg-green-100 text-green-800 border-green-300 text-xs">
                <CheckCircle2 className="w-3 h-3 mr-1" />
                Connected
              </Badge>
            )}
            {status === 'failed' && (
              <Badge variant="destructive" className="text-xs">
                <XCircle className="w-3 h-3 mr-1" />
                Failed
              </Badge>
            )}
            {status === 'connected' && (
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2"
                aria-label="Hide AI connection settings"
                onClick={() => setExpanded(false)}
              >
                <ChevronUp className="w-3 h-3" />
              </Button>
            )}
          </div>
        </div>

        {/* Provider selector */}
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground shrink-0">Provider:</span>
          <Select
            value={provider ?? llmProvider}
            onValueChange={(v) => {
              if (disabled) return;
              connection.setProvider(v as 'ollama' | 'lmstudio');
            }}
            disabled={disabled}
          >
            <SelectTrigger aria-label="Provider" className="h-8 text-xs w-auto">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ollama">Ollama</SelectItem>
              <SelectItem value="lmstudio">LM Studio</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {/* URL + Connect */}
        <div className="flex gap-2">
          <Input
            aria-label="Server URL"
            placeholder={PROVIDERS[provider ?? llmProvider].defaultUrl}
            value={urlInput}
            onChange={(e) => { if (!disabled) connection.setUrl(e.target.value); }}
            disabled={disabled}
            className="font-mono text-sm h-9"
          />
          <Button
            size="sm"
            className="h-9"
            onClick={() => { if (!disabled) void connection.connect(); }}
            disabled={disabled || isConnecting || !urlInput.trim()}
          >
            {isConnecting ? (
              <Loader2 className="w-4 h-4 animate-spin mr-1" />
            ) : (
              <Plug className="w-4 h-4 mr-1" />
            )}
            Connect
          </Button>
        </div>

        {/* Model selector (after connected) */}
        {models.length > 0 && (
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground shrink-0">Model:</span>
            <Select
              value={llmModel || ''}
              onValueChange={handleModelChange}
              disabled={disabled}
            >
              <SelectTrigger aria-label="Model" className="h-8 text-xs">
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
          </div>
        )}

        {/* Help when disconnected */}
        {connectionError && <p role="alert" className="text-xs text-destructive">{connectionError}</p>}
        {status === 'failed' && (
          <div className="text-xs text-muted-foreground space-y-2 pt-1">
            <p className="font-medium text-foreground">Quick Setup:</p>
            {(provider ?? llmProvider) === 'ollama' ? (
              <ol className="list-decimal list-inside space-y-1">
                <li>
                  Install{' '}
                  <a href="https://ollama.com" target="_blank" rel="noopener noreferrer" className="underline text-primary">
                    Ollama
                  </a>
                </li>
                <li>
                  Open Terminal and run:
                  <div className="mt-1 space-y-1">
                    <code className="block bg-muted px-2 py-1 rounded text-[11px]">ollama pull llama3.2</code>
                    <code className="block bg-muted px-2 py-1 rounded text-[11px]">OLLAMA_ORIGINS=&quot;*&quot; ollama serve</code>
                  </div>
                </li>
                <li>Click <strong>Connect</strong> above</li>
              </ol>
            ) : (
              <ol className="list-decimal list-inside space-y-1">
                <li>
                  Install{' '}
                  <a href="https://lmstudio.ai" target="_blank" rel="noopener noreferrer" className="underline text-primary">
                    LM Studio
                  </a>
                </li>
                <li>Download a model and start the local server (port 1234)</li>
                <li>Enable CORS: Settings → Developer → Enable CORS</li>
                <li>Click <strong>Connect</strong> above</li>
              </ol>
            )}
            {(provider ?? llmProvider) === 'ollama' && (
              <p className="text-[11px] opacity-70">
                The <code>OLLAMA_ORIGINS</code> flag allows your browser to connect to the local AI. On Mac, run{' '}
                <code>launchctl setenv OLLAMA_ORIGINS &quot;*&quot;</code> to make it permanent.
              </p>
            )}
          </div>
        )}

        {/* Remote URL Warning Dialog */}
        <RemoteServerWarningDialog server={connection.pendingServer} remember={connection.rememberRemote}
          disabled={disabled} onRememberChange={connection.setRememberRemote}
          onConfirm={connection.confirmRemote} onCancel={connection.cancelRemote} />
      </div>
      {differentServer ? (
        <div className="space-y-2 text-sm">
          <p>Connect to the new server or use your saved connection before choosing a statement.</p>
          <p className="break-all text-xs text-muted-foreground">
            {PROVIDERS[llmProvider].name} · {llmServerUrl} · {llmModel || 'No model selected'}
          </p>
          <Button variant="outline" size="sm" disabled={disabled} onClick={() => void connection.connectSaved()}>
            Use saved connection
          </Button>
        </div>
      ) : children}
    </>
  );
}
