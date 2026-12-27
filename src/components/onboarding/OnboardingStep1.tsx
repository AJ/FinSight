'use client';

import { useEffect, useCallback, useRef, useMemo } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Loader2, CheckCircle2, XCircle, Plug, Cpu } from 'lucide-react';
import { cn } from '@/lib/utils';
import { LLMProvider, PROVIDERS, ModelInfo } from '@/lib/llm/types';
import { useServerConnection } from '@/components/llm/useServerConnection';
import { RemoteServerWarningDialog } from '@/components/llm/RemoteServerWarningDialog';
import type { ConnectionStatus } from './OnboardingWizard';

interface OnboardingStep1Props {
  onComplete: (provider: LLMProvider, serverUrl: string, models: string[], modelInfos: ModelInfo[]) => void;
  initialProvider: LLMProvider | null;
  initialUrl: string;
  initialConnectionStatus: ConnectionStatus;
  initialModels: string[];
  initialModelInfos?: ModelInfo[];
  initialError: string | null;
  onConnectionStatusChange: (status: ConnectionStatus) => void;
  onModelsChange: (models: string[]) => void;
  onErrorChange: (error: string | null) => void;
}

export function OnboardingStep1({
  onComplete,
  initialProvider,
  initialUrl,
  initialConnectionStatus,
  initialModels,
  initialModelInfos,
  initialError,
  onConnectionStatusChange,
  onModelsChange,
  onErrorChange,
}: OnboardingStep1Props) {
  const connection = useServerConnection({
    initialProvider, initialUrl, commitOnConnect: false,
    initialState: initialConnectionStatus,
    initialModels: initialModelInfos ?? initialModels.map(id => ({ id })),
    initialError,
  });
  const selectedProvider = connection.provider;
  const serverUrl = connection.url;
  const connectionStatus: ConnectionStatus = connection.state === 'idle' ? 'disconnected' : connection.state;
  const models = useMemo(() => connection.models.map(model => model.id), [connection.models]);
  const modelInfos = connection.models;
  const error = connection.error;
  const callbacks = useRef({ onConnectionStatusChange, onModelsChange, onErrorChange });
  useEffect(() => { callbacks.current = { onConnectionStatusChange, onModelsChange, onErrorChange }; });

  useEffect(() => { callbacks.current.onConnectionStatusChange(connectionStatus); }, [connectionStatus]);
  useEffect(() => { callbacks.current.onModelsChange(models); }, [models]);
  useEffect(() => { callbacks.current.onErrorChange(error); }, [error]);

  const handleProviderSelect = useCallback((provider: LLMProvider) => {
    connection.setProvider(provider);
  }, [connection]);

  const handleContinue = useCallback(() => {
    if (connectionStatus === 'connected' && selectedProvider) {
      onComplete(selectedProvider, serverUrl, models, modelInfos);
    }
  }, [connectionStatus, models, modelInfos, onComplete, selectedProvider, serverUrl]);

  const canContinue =
    connectionStatus === 'connected' && selectedProvider !== null && models.length > 0;

  const handleUrlChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    connection.setUrl(e.target.value);
  }, [connection]);

  const handleTest = useCallback(() => {
    void connection.connect();
  }, [connection]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      handleTest();
    }
  }, [handleTest]);

  return (
    <div className="space-y-6">
      {/* Provider Selection */}
      <div className="grid grid-cols-2 gap-4">
        <Card
          className={cn(
            'cursor-pointer transition-all duration-200',
            selectedProvider === 'ollama'
              ? 'border-primary bg-primary/5'
              : 'hover:border-primary/50'
          )}
          onClick={() => handleProviderSelect('ollama')}
        >
          <CardHeader className="pb-3">
            <div className="flex items-center gap-2">
              <Plug className="w-5 h-5 text-primary" />
              <CardTitle className="text-lg">Ollama</CardTitle>
            </div>
            <CardDescription className="text-xs">
              Free, open-source, runs locally
            </CardDescription>
          </CardHeader>
          <CardContent>
            {selectedProvider === 'ollama' && (
              <Badge variant="default" className="mt-2">Selected</Badge>
            )}
          </CardContent>
        </Card>

        <Card
          className={cn(
            'cursor-pointer transition-all duration-200',
            selectedProvider === 'lmstudio'
              ? 'border-primary bg-primary/5'
              : 'hover:border-primary/50'
          )}
          onClick={() => handleProviderSelect('lmstudio')}
        >
          <CardHeader className="pb-3">
            <div className="flex items-center gap-2">
              <Cpu className="w-5 h-5 text-primary" />
              <CardTitle className="text-lg">LM Studio</CardTitle>
            </div>
            <CardDescription className="text-xs">
              User-friendly GUI, multiple models
            </CardDescription>
          </CardHeader>
          <CardContent>
            {selectedProvider === 'lmstudio' && (
              <Badge variant="default" className="mt-2">Selected</Badge>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Server URL */}
      <div className="space-y-2">
        <Label htmlFor="serverUrl">Server URL</Label>
        <div className="flex gap-2">
          <Input
            id="serverUrl"
            value={serverUrl}
            onChange={handleUrlChange}
            onKeyDown={handleKeyDown}
            placeholder={selectedProvider ? PROVIDERS[selectedProvider].defaultUrl : PROVIDERS.ollama.defaultUrl}
            className="flex-1"
            disabled={!selectedProvider}
            title={!selectedProvider ? 'Select a provider first' : undefined}
          />
          <Button
            onClick={handleTest}
            variant="outline"
            size="sm"
            disabled={!selectedProvider || !serverUrl || connectionStatus === 'connecting'}
            title={!selectedProvider ? 'Select a provider first' : undefined}
          >
            {connectionStatus === 'connecting' ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : connectionStatus === 'connected' ? (
              <CheckCircle2 className="w-4 h-4 text-green-500" />
            ) : connectionStatus === 'failed' ? (
              <>
                <XCircle className="w-4 h-4 text-red-500" />
                Retry
              </>
            ) : (
              'Connect'
            )}
          </Button>
        </div>
        {error && <p className="text-sm text-red-600">{error}</p>}
        {connectionStatus === 'connected' && models.length > 0 && (
          <p className="text-sm text-green-600">
            Connected! Found {models.length} model(s)
          </p>
        )}
      </div>

      {/* Navigation */}
      <div className="flex justify-end pt-4">
        <Button onClick={handleContinue} disabled={!canContinue}>
          Continue
        </Button>
      </div>
      <RemoteServerWarningDialog server={connection.pendingServer} remember={connection.rememberRemote}
        onRememberChange={connection.setRememberRemote} onConfirm={connection.confirmRemote} onCancel={connection.cancelRemote} />
    </div>
  );
}
