import { useSettingsStore } from '@/lib/store/settingsStore';
import type { LLMProvider } from '@/lib/llm/types';

/** Real settings, not a replacement context resolver. */
export function setTestContext(info: { contextLength?: number; source?: string; provider?: LLMProvider; modelId?: string | null }) {
  const current = useSettingsStore.getState();
  const provider = info.provider ?? current.llmProvider;
  useSettingsStore.setState({ llmModelContextLength: info.contextLength ?? null,
    llmProvider: provider, llmModel: info.modelId === undefined ? current.llmModel : info.modelId,
    llmServerUrl: provider === 'ollama' ? 'http://localhost:11434' : 'http://localhost:1234', tokenBudgetProfiles: {} });
}

/** Only the HTTP boundary is controlled; model discovery still runs in the real adapter. */
export function withModelDiscovery(generate: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    if (method === 'GET' && ['/api/tags', '/api/v1/models', '/v1/models'].includes(url.pathname)) {
      return Response.json(url.pathname === '/v1/models' ? { data: [] } : { models: [] });
    }
    return generate(input, init);
  };
}
