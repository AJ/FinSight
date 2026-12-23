import { beforeEach, describe, expect, it } from 'vitest';
import { getLlmRuntime, useSettingsStore } from '@/lib/store/settingsStore';

describe('settings runtime selection', () => {
  beforeEach(() => useSettingsStore.setState({
    llmProvider: 'ollama', llmServerUrl: 'http://localhost:11434',
    llmModel: null, llmModelContextLength: null,
  }));

  it('keeps the selected model and context when the same model is selected again', () => {
    useSettingsStore.getState().setLLMModel('qwen3-4b');
    useSettingsStore.getState().setModelContextLength(8192, getLlmRuntime(useSettingsStore.getState()));
    useSettingsStore.getState().setLLMModel('qwen3-4b');
    expect(useSettingsStore.getState().llmModelContextLength).toBe(8192);
  });

  it('keeps a custom URL and model when the same provider is selected again', () => {
    useSettingsStore.getState().setLLMServerUrl('http://10.0.0.5:11434');
    useSettingsStore.getState().setLLMModel('qwen3-4b');
    useSettingsStore.getState().setLLMProvider('ollama');
    expect(useSettingsStore.getState()).toMatchObject({
      llmServerUrl: 'http://10.0.0.5:11434', llmModel: 'qwen3-4b',
    });
  });

  it('invalidates a context length when the model changes', () => {
    useSettingsStore.getState().setLLMModel('qwen3-4b');
    useSettingsStore.getState().setModelContextLength(8192, getLlmRuntime(useSettingsStore.getState()));
    useSettingsStore.getState().setLLMModel('llama3-8b');
    expect(useSettingsStore.getState().llmModelContextLength).toBeNull();
  });

  it('ignores context updates from a previously selected runtime', () => {
    useSettingsStore.getState().setLLMModel('old');
    const oldRuntime = getLlmRuntime(useSettingsStore.getState());
    useSettingsStore.getState().setLLMModel('new');
    useSettingsStore.getState().setModelContextLength(8192, oldRuntime);
    expect(useSettingsStore.getState().llmModelContextLength).toBeNull();
  });

  it('drops retired probe data while preserving real request observations on storage migration', async () => {
    const profile = { inputs: [{ characters: 2000, tokens: 1000 }], outputs: [] };
    localStorage.setItem('settings-storage', JSON.stringify({ version: 5, state: {
      llmProvider: 'ollama', llmModel: 'qwen3-4b',
      calibrationByModel: { 'ollama|qwen3-4b|probe-v3': { inputCharsPerToken: 2, outputTokensPerInputLine: 90 } },
      tokenBudgetProfiles: { 'observed-request': profile },
    } }));
    await useSettingsStore.persist.rehydrate();
    const state = useSettingsStore.getState();
    expect(Object.hasOwn(state, 'calibrationByModel')).toBe(false);
    expect(state.tokenBudgetProfiles['observed-request']).toEqual(profile);
    expect(state.llmModel).toBe('qwen3-4b');
  });
});
