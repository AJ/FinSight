import { beforeEach, describe, expect, it, vi } from 'vitest';
import { activateVerifiedServer, prepareServerConnection, selectVerifiedModel } from '@/lib/llm/serverConnection';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { useLLMConnectionStore } from '@/lib/store/llmConnectionStore';

const catalog = { provider: 'lmstudio' as const, baseUrl: 'http://localhost:1234', models: [
  { id: 'first', contextLength: 8192 }, { id: 'second', contextLength: 16384 },
] };

beforeEach(() => {
  useSettingsStore.setState({
    llmProvider: 'ollama', llmServerUrl: 'http://localhost:11434',
    llmModel: 'old', llmModelContextLength: null,
  });
  useLLMConnectionStore.setState(useLLMConnectionStore.getInitialState(), true);
});

describe('shared LLM server connection', () => {
  it('rejects invalid URL input before it can become a candidate', () => {
    const result = prepareServerConnection('lmstudio', 'ftp://example.com');
    expect(result.ok).toBe(false);
    expect(useSettingsStore.getState().llmServerUrl).toBe('http://localhost:11434');
  });

  it('classifies a loopback-looking DNS name as remote', () => {
    const result = prepareServerConnection('lmstudio', '127.attacker.com:1234');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.server).toMatchObject({ baseUrl: 'http://127.attacker.com:1234', isRemote: true });
  });

  it('publishes one verified runtime with the chosen model context length', () => {
    activateVerifiedServer(catalog, 'first', { connected: true, models: catalog.models, selectedModel: 'first' });
    expect(useSettingsStore.getState()).toMatchObject({
      llmProvider: 'lmstudio', llmServerUrl: catalog.baseUrl,
      llmModel: 'first', llmModelContextLength: 8192,
    });
    expect(useLLMConnectionStore.getState()).toMatchObject({
      status: { connected: true, selectedModel: 'first' }, cachedModel: 'first',
    });
    expect(selectVerifiedModel(catalog, 'second')).toBe(true);
    expect(useSettingsStore.getState()).toMatchObject({ llmModel: 'second', llmModelContextLength: 16384 });
    expect(useLLMConnectionStore.getState().status?.selectedModel).toBe('second');
  });

  it('does not extend the age of a catalog when switching models', () => {
    vi.useFakeTimers();
    try {
      activateVerifiedServer(catalog, 'first', { connected: true, models: catalog.models, selectedModel: 'first' });
      const checked = useLLMConnectionStore.getState().lastChecked;
      vi.advanceTimersByTime(29000);
      expect(selectVerifiedModel(catalog, 'second')).toBe(true);
      expect(useLLMConnectionStore.getState().lastChecked).toBe(checked);
    } finally { vi.useRealTimers(); }
  });

  it('restores the previous model and context when a selection cannot be saved', () => {
    activateVerifiedServer(catalog, 'first', { connected: true, models: catalog.models, selectedModel: 'first' });
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage full', 'QuotaExceededError');
    });
    const onError = vi.fn();
    try {
      expect(selectVerifiedModel({ ...catalog, onError }, 'second')).toBe(false);
      expect(onError).toHaveBeenCalledWith(expect.stringContaining('couldn’t save'));
      expect(useSettingsStore.getState()).toMatchObject({ llmModel: 'first', llmModelContextLength: 8192 });
      expect(useLLMConnectionStore.getState().status?.selectedModel).toBe('first');
    } finally { write.mockRestore(); }
  });

  it('rejects an old list even when the same model is still on the same server', () => {
    activateVerifiedServer(catalog, 'first', { connected: true, models: catalog.models, selectedModel: 'first' });
    const fresh = [{ id: 'first' }, { id: 'second', contextLength: 4096 }];
    activateVerifiedServer(catalog, 'first', { connected: true, models: fresh, selectedModel: 'first' });
    expect(selectVerifiedModel(catalog, 'second')).toBe(false);
    expect(useSettingsStore.getState().llmModel).toBe('first');
    expect(selectVerifiedModel({ ...catalog, models: fresh }, 'second')).toBe(true);
    expect(useSettingsStore.getState().llmModelContextLength).toBe(4096);
  });

  it('refuses an unverified model and a catalog from a different active server', () => {
    expect(() => activateVerifiedServer(catalog, 'absent', {
      connected: true, models: catalog.models, selectedModel: null,
    })).toThrow(/absent/);
    expect(selectVerifiedModel(catalog, 'first')).toBe(false);
    expect(useSettingsStore.getState().llmServerUrl).toBe('http://localhost:11434');
  });
});
