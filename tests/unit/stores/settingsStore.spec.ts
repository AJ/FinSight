import { describe, it, expect, beforeEach } from 'vitest';
import {
  useSettingsStore,
  getLlmRuntime,
  validateLlmServerUrl,
  getConfirmedRemoteUrls,
  confirmRemoteUrl,
  isRemoteUrlConfirmed,
} from '@/lib/store/settingsStore';
import { formatCurrency } from '@/lib/currencyFormatter';
import { currencyScale, minorUnits } from '@/lib/currencyPrecision';
import { PROVIDERS } from '@/lib/llm/types';
import { getBaseCurrencyLock } from '@/lib/store/baseCurrencyPolicy';

const initialState = {
  currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
  dateFormat: 'auto',
  theme: 'light' as const,
  llmProvider: 'ollama' as const,
  llmServerUrl: PROVIDERS.ollama.defaultUrl,
  llmModel: null,
  llmModelContextLength: null,
};

describe('useSettingsStore', () => {
  beforeEach(() => {
    useSettingsStore.setState(initialState);
    localStorage.clear();
  });

  describe('setCurrency', () => {
    it.each([
      ['transaction-storage', { transactions: [{}], bankSummaries: [] }],
      ['transaction-storage', { transactions: [], bankSummaries: [{}] }],
      ['credit-card-storage', { statements: [{}] }],
    ])('blocks a currency change for imported data in %s without modifying storage', (key, state) => {
      localStorage.setItem(key, JSON.stringify({ state, version: 4 }));
      const savedData = localStorage.getItem(key);
      const settings = useSettingsStore.getState();
      const savedSettings = localStorage.getItem('settings-storage');
      expect(getBaseCurrencyLock()).toBe('imported_data');
      expect(settings.setCurrency({ code: 'USD', symbol: '$', name: 'US Dollar' })).toBe(false);
      expect(useSettingsStore.getState()).toBe(settings);
      expect(localStorage.getItem(key)).toBe(savedData);
      expect(localStorage.getItem('settings-storage')).toBe(savedSettings);
    });

    it('blocks changes during a pending review, including an empty review', () => {
      sessionStorage.setItem('review-session-v1', JSON.stringify({ transactions: [] }));
      expect(useSettingsStore.getState().setCurrency({ code: 'USD', symbol: '$', name: 'US Dollar' })).toBe(false);
      expect(useSettingsStore.getState().currency.code).toBe('INR');
      expect(sessionStorage.getItem('review-session-v1')).not.toBeNull();
    });

    it('blocks changing currency when only saved budgets exist', () => {
      const budget = { month: '2026-04', income: 1000, allocations: [], hiddenCategories: [], createdAt: '', updatedAt: '' };
      const saved = JSON.stringify({ state: { periods: { '2026-04': budget } }, version: 0 });
      localStorage.setItem('budget-storage', saved);
      expect(getBaseCurrencyLock()).toBe('saved_budgets');
      expect(useSettingsStore.getState().setCurrency({ code: 'USD', symbol: '$', name: 'US Dollar' })).toBe(false);
      expect(useSettingsStore.getState().currency.code).toBe('INR');
      expect(localStorage.getItem('budget-storage')).toBe(saved);
    });

    it.each(['not json', '{"state":{}}', '{"state":{"periods":[]}}'])('fails closed for unreadable budgets: %s', raw => {
      localStorage.setItem('budget-storage', raw);
      expect(getBaseCurrencyLock()).toBe('storage_unavailable');
      expect(useSettingsStore.getState().setCurrency({ code: 'USD', symbol: '$', name: 'US Dollar' })).toBe(false);
    });

    it.each(['not json', '{"state":null}', '{"state":{}}', '{"state":{"transactions":null}}'])('fails closed for unreadable saved data: %s', raw => {
      localStorage.setItem('transaction-storage', raw);
      expect(getBaseCurrencyLock()).toBe('storage_unavailable');
      expect(useSettingsStore.getState().setCurrency({ code: 'USD', symbol: '$', name: 'US Dollar' })).toBe(false);
      expect(localStorage.getItem('transaction-storage')).toBe(raw);
    });

    it('allows changes with empty saved stores and no pending review', () => {
      localStorage.setItem('transaction-storage', JSON.stringify({ state: { transactions: [], bankSummaries: [] } }));
      localStorage.setItem('credit-card-storage', JSON.stringify({ state: { statements: [] } }));
      localStorage.setItem('budget-storage', JSON.stringify({ state: { periods: {} } }));
      expect(getBaseCurrencyLock()).toBe('unlocked');
      expect(useSettingsStore.getState().setCurrency({ code: 'USD', symbol: '$', name: 'US Dollar' })).toBe(true);
      expect(useSettingsStore.getState().currency.code).toBe('USD');
    });

    it('treats selecting the current currency as a no-op even while locked', () => {
      sessionStorage.setItem('review-session-v1', '{}');
      const before = useSettingsStore.getState();
      expect(before.setCurrency({ ...before.currency, name: 'Another label' })).toBe(true);
      expect(useSettingsStore.getState()).toBe(before);
    });

    it('updates currency', () => {
      useSettingsStore.getState().setCurrency({ code: 'USD', symbol: '$', name: 'US Dollar' });
      expect(useSettingsStore.getState().currency.code).toBe('USD');
    });
  });

  describe('setDateFormat', () => {
    it('updates dateFormat', () => {
      useSettingsStore.getState().setDateFormat('MM/DD/YYYY');
      expect(useSettingsStore.getState().dateFormat).toBe('MM/DD/YYYY');
    });
  });

  describe('setTheme', () => {
    it('updates theme', () => {
      useSettingsStore.getState().setTheme('dark');
      expect(useSettingsStore.getState().theme).toBe('dark');
    });
  });

  describe('getAvailableCurrencies', () => {
    it('offers the complete supported list and handles currency precision without persisting parser rules', () => {
      const expected = 'INR USD EUR GBP JPY CNY AUD CAD CHF SEK NOK DKK SGD HKD NZD ZAR BRL MXN ARS CLP COP MYR THB IDR PHP VND KRW TWD TRY RUB PLN CZK HUF RON ILS AED SAR QAR KWD BHD OMR EGP NGN KES GHS PKR BDT LKR NPR'.split(' ');
      const available = useSettingsStore.getState().getAvailableCurrencies();
      expect(available.map(c => c.code).sort()).toEqual(expected.sort());
      // Start with a change. Re-selecting the initial INR is a no-op without a storage write.
      for (const currency of [...available].reverse()) {
        const { code } = currency;
        const scale = ['KWD','BHD','OMR'].includes(code) ? 1000
          : ['JPY','CLP','VND','KRW'].includes(code) ? 1 : 100;
        expect(currencyScale(code), code).toBe(scale);
        expect(minorUnits(1 / scale, scale)).toBe(1);
        expect(formatCurrency(1 / scale, currency)).not.toEqual(formatCurrency(0, currency));
        expect(useSettingsStore.getState().setCurrency(currency)).toBe(true);
        const saved = JSON.parse(localStorage.getItem('settings-storage')!).state.currency;
        expect(saved).toEqual({ code, symbol: currency.symbol, name: currency.name });
      }
    });

    it('returns a non-empty currency list', () => {
      const currencies = useSettingsStore.getState().getAvailableCurrencies();
      expect(currencies.length).toBeGreaterThan(0);
      expect(currencies[0]).toHaveProperty('code');
      expect(currencies[0]).toHaveProperty('symbol');
    });
  });

  describe('setLLMProvider', () => {
    it('auto-switches URL to localhost for lmstudio', () => {
      useSettingsStore.getState().setLLMProvider('lmstudio');
      expect(useSettingsStore.getState().llmServerUrl).toBe('http://localhost:1234');
    });

    it('auto-switches URL to localhost for ollama', () => {
      useSettingsStore.getState().setLLMProvider('ollama');
      expect(useSettingsStore.getState().llmServerUrl).toBe('http://localhost:11434');
    });

    it('clears model when switching providers', () => {
      useSettingsStore.getState().setLLMModel('some-model');
      useSettingsStore.getState().setLLMProvider('lmstudio');
      expect(useSettingsStore.getState().llmModel).toBeNull();
    });

    it('clears context length when switching providers', () => {
      useSettingsStore.getState().setLLMModel('llama3');
      const settings = useSettingsStore.getState();
      settings.setModelContextLength(4096, getLlmRuntime(settings));
      useSettingsStore.getState().setLLMProvider('lmstudio');
      expect(useSettingsStore.getState().llmModelContextLength).toBeNull();
    });
  });

  describe('setLLMServerUrl', () => {
    it('sets sanitized URL for valid input', () => {
      useSettingsStore.getState().setLLMServerUrl('http://192.168.1.100:11434');
      expect(useSettingsStore.getState().llmServerUrl).toBe('http://192.168.1.100:11434');
    });

    it('sets raw URL for unparseable input', () => {
      useSettingsStore.getState().setLLMServerUrl('');
      expect(useSettingsStore.getState().llmServerUrl).toBe('');
    });
  });

  describe('setLLMModel', () => {
    it('sets model name', () => {
      useSettingsStore.getState().setLLMModel('llama3');
      expect(useSettingsStore.getState().llmModel).toBe('llama3');
    });

    it('clears model with null', () => {
      useSettingsStore.getState().setLLMModel('llama3');
      useSettingsStore.getState().setLLMModel(null);
      expect(useSettingsStore.getState().llmModel).toBeNull();
    });
  });

  describe('setModelContextLength', () => {
    it('sets context length', () => {
      useSettingsStore.getState().setLLMModel('llama3');
      const settings = useSettingsStore.getState();
      settings.setModelContextLength(8192, getLlmRuntime(settings));
      expect(useSettingsStore.getState().llmModelContextLength).toBe(8192);
    });

    it('clears with null', () => {
      useSettingsStore.getState().setLLMModel('llama3');
      const settings = useSettingsStore.getState();
      settings.setModelContextLength(8192, getLlmRuntime(settings));
      settings.setModelContextLength(null, getLlmRuntime(settings));
      expect(useSettingsStore.getState().llmModelContextLength).toBeNull();
    });

    it('discards an old-server observation while preserving the cache for equivalent URLs', () => {
      useSettingsStore.getState().setLLMModel('llama3');
      const settings = useSettingsStore.getState();
      const oldRuntime = getLlmRuntime(settings);
      settings.setModelContextLength(8192, oldRuntime);
      settings.setLLMServerUrl('  http://localhost:11434/  ');
      expect(useSettingsStore.getState().llmModelContextLength).toBe(8192);
      settings.setLLMServerUrl('http://localhost:11435');
      expect(useSettingsStore.getState().llmModelContextLength).toBeNull();
      settings.setModelContextLength(16384, { ...oldRuntime, baseUrl: 'http://localhost:11435' });
      settings.setModelContextLength(8192, oldRuntime);
      expect(useSettingsStore.getState().llmModelContextLength).toBe(16384);
    });
  });
});

describe('validateLlmServerUrl', () => {
  it('validates localhost URL', () => {
    const result = validateLlmServerUrl('http://localhost:11434');
    expect(result.valid).toBe(true);
    expect(result.isRemote).toBe(false);
    expect(result.warning).toBeUndefined();
  });

  it('adds protocol when missing', () => {
    const result = validateLlmServerUrl('localhost:11434');
    expect(result.valid).toBe(true);
    expect(result.sanitized).toBe('http://localhost:11434');
  });

  it('strips trailing slashes', () => {
    const result = validateLlmServerUrl('http://localhost:11434///');
    expect(result.sanitized).toBe('http://localhost:11434');
  });

  it('flags remote URLs', () => {
    const result = validateLlmServerUrl('http://192.168.1.100:11434');
    expect(result.valid).toBe(true);
    expect(result.isRemote).toBe(true);
    expect(result.warning).toBeDefined();
  });

  it('rejects empty URL', () => {
    const result = validateLlmServerUrl('');
    expect(result.valid).toBe(false);
    expect(result.error).toBeDefined();
  });

  it('rejects non-http protocol (ftp://)', () => {
    const result = validateLlmServerUrl('ftp://example.com:21');
    expect(result.valid).toBe(false);
    expect(result.error).toBe('Only HTTP and HTTPS protocols are allowed');
    expect(result.isRemote).toBe(false);
  });

  it('rejects non-http protocol (javascript:)', () => {
    const result = validateLlmServerUrl('javascript:alert(1)');
    expect(result.valid).toBe(false);
    expect(result.error).toBe('Only HTTP and HTTPS protocols are allowed');
  });

  it('recognizes IPv6 loopback [::1] as local', () => {
    const result = validateLlmServerUrl('http://[::1]:11434');
    expect(result.valid).toBe(true);
    expect(result.isRemote).toBe(false);
    expect(result.warning).toBeUndefined();
  });

  it('recognizes a numeric 127.x.x.x loopback address as local', () => {
    const result = validateLlmServerUrl('http://127.0.0.5:11434');
    expect(result.valid).toBe(true);
    expect(result.isRemote).toBe(false);
    expect(result.warning).toBeUndefined();
  });

  it.each(['127.attacker.com', 'localhost.attacker.com'])(
    'warns for a remote hostname that resembles a local address: %s', hostname => {
      const result = validateLlmServerUrl(`http://${hostname}:1234`);
      expect(result.valid).toBe(true);
      expect(result.isRemote).toBe(true);
      expect(result.warning).toContain(hostname);
    },
  );

  it('still accepts a valid non-loopback IPv4 server URL with a remote warning', () => {
    const result = validateLlmServerUrl('http://192.168.0.122:8888');
    expect(result.valid).toBe(true);
    expect(result.sanitized).toBe('http://192.168.0.122:8888');
    expect(result.isRemote).toBe(true);
    expect(result.warning).toContain('192.168.0.122');
  });

  it('recognizes 0.0.0.0 as local', () => {
    const result = validateLlmServerUrl('http://0.0.0.0:11434');
    expect(result.valid).toBe(true);
    expect(result.isRemote).toBe(false);
  });

  it('accepts https URLs', () => {
    const result = validateLlmServerUrl('https://my-llm-server.example.com');
    expect(result.valid).toBe(true);
    expect(result.isRemote).toBe(true);
    expect(result.sanitized).toBe('https://my-llm-server.example.com');
  });

  it('trims whitespace from input', () => {
    const result = validateLlmServerUrl('  http://localhost:11434  ');
    expect(result.valid).toBe(true);
    expect(result.sanitized).toBe('http://localhost:11434');
  });

  it.each(['http://', 'https://', 'http:///'])('rejects a scheme with no server hostname: %s', input => {
    const result = validateLlmServerUrl(input);
    expect(result.valid).toBe(false);
    expect(result.error).toBe('Invalid URL format');
    expect(result.sanitized).toBe('');
  });

  it('includes hostname in remote warning', () => {
    const result = validateLlmServerUrl('http://myserver.com:8080');
    expect(result.warning).toContain('myserver.com');
  });

  it('rejects malformed http:// URL that fails validator', () => {
    // http:// with invalid characters should fail at the "starts with http but
    // fails validator" branch (line 33)
    const result = validateLlmServerUrl('http://[invalid-ipv6');
    expect(result.valid).toBe(false);
    expect(result.error).toBe('Invalid URL format');
  });
});

describe('remote URL confirmation', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('starts with empty confirmed set', () => {
    const urls = getConfirmedRemoteUrls();
    expect(urls.size).toBe(0);
  });

  it('confirmRemoteUrl adds to confirmed set', () => {
    confirmRemoteUrl('http://192.168.1.100:11434');
    expect(isRemoteUrlConfirmed('http://192.168.1.100:11434')).toBe(true);
  });

  it('isRemoteUrlConfirmed returns false for unconfirmed URL', () => {
    expect(isRemoteUrlConfirmed('http://example.com')).toBe(false);
  });

  it('getConfirmedRemoteUrls returns empty Set for corrupted JSON in localStorage', () => {
    localStorage.setItem('confirmedRemoteLlmUrls', '{not valid json}');
    const urls = getConfirmedRemoteUrls();
    expect(urls).toBeInstanceOf(Set);
    expect(urls.size).toBe(0);
  });

  it('confirmRemoteUrl catches localStorage failure gracefully', () => {
    // Temporarily make localStorage.setItem throw
    const originalSetItem = localStorage.setItem.bind(localStorage);
    localStorage.setItem = () => { throw new Error('QuotaExceededError'); };

    // Should not throw
    expect(() => confirmRemoteUrl('http://example.com')).not.toThrow();

    // Restore
    localStorage.setItem = originalSetItem;
  });
});

describe('settingsStore persist migrate', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('drops a legacy unowned capacity while retaining its runtime and usage measurements', async () => {
    const profiles = { example: { inputs: [{ characters: 100, tokens: 30 }], outputs: [] } };
    localStorage.setItem('settings-storage', JSON.stringify({ version: 4, state: {
      llmProvider: 'lmstudio', llmServerUrl: 'http://localhost:1235', llmModel: 'same-model',
      llmModelContextLength: 4096, tokenBudgetProfiles: profiles,
    } }));
    await useSettingsStore.persist.rehydrate();
    expect(useSettingsStore.getState()).toMatchObject({
      llmProvider: 'lmstudio', llmServerUrl: 'http://localhost:1235', llmModel: 'same-model',
      llmModelContextLength: null, tokenBudgetProfiles: profiles,
    });
  });

  it('fills missing fields from old persisted state', async () => {
    // Simulate a v0 state missing llmProvider and llmModelContextLength
    const oldState = {
      state: {
        currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
        dateFormat: 'auto',
        theme: 'light',
        llmServerUrl: 'http://localhost:11434',
        llmModel: null,
        // llmProvider and llmModelContextLength are missing
      },
      version: 0,
    };

    localStorage.setItem('settings-storage', JSON.stringify(oldState));

    const { useSettingsStore: freshStore } = await import('@/lib/store/settingsStore?' + Date.now());

    // Migrate should have added the missing fields with defaults
    expect(freshStore.getState().llmProvider).toBe('ollama');
    expect(freshStore.getState().llmModelContextLength).toBeNull();

    localStorage.removeItem('settings-storage');
  });
});
