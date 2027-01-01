import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logCurrencyEvidence } from '@/lib/parsers/currencyEvidence';
beforeEach(() => {
  vi.stubEnv('DEBUG_LOGGING', 'false');
  vi.stubEnv('SENSITIVE_DEBUG_LOGGING', 'false');
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('currency diagnostic snapshots', () => {
  it('captures independent scalar fields with correlation, without mutable references or descriptions', () => {
    vi.stubEnv('DEBUG_LOGGING', 'true');
    const row = { id: 'test-row', sourceLine: 17, amount: 852.58, localCurrency: { code: 'INR' },
      originalCurrency: { code: 'USD' }, originalAmount: 9.65, isInternational: true,
      description: 'Private merchant', cardHolder: 'Private name' };
    logCurrencyEvidence('canonical transactions', [row], { runId: 'run-a' });
    const output = vi.mocked(console.log);
    row.originalAmount = 852.58;
    expect(output).toHaveBeenCalledOnce();
    const [origin, label, encoded] = output.mock.calls[0];
    expect(origin).toBe('[lib/parsers/currencyEvidence.ts:logCurrencyEvidence]');
    expect(label).toBe('currency evidence');
    expect(typeof encoded).toBe('string');
    expect(JSON.parse(String(encoded))).toMatchObject({ stage: 'canonical transactions', runId: 'run-a',
      rows: [{ id: 'test-row', sourceLine: 17, amount: 852.58, billedCurrency: 'INR', originalCurrency: 'USD', originalAmount: 9.65 }] });
    expect(String(encoded)).not.toContain('Private');
  });

  it('distinguishes missing, explicit null and zero in raw extraction', () => {
    vi.stubEnv('DEBUG_LOGGING', 'true');
    logCurrencyEvidence('parsed', [{ localCurrency: 'INR', originalAmount: null }, { originalAmount: 0 }], { runId: 'run-a', chunk: 2, attempt: 3 });
    const encoded = vi.mocked(console.log).mock.calls[0][2];
    expect(JSON.parse(String(encoded))).toMatchObject({ chunk: 2, attempt: 3, rows: [
      { billedCurrency: 'INR', originalCurrency: '<missing>', originalAmount: null },
      { billedCurrency: '<missing>', originalCurrency: '<missing>', originalAmount: 0 },
    ] });
  });

  it.each(['DEBUG_LOGGING', 'SENSITIVE_DEBUG_LOGGING'])('only reads currency details after enabling %s', flag => {
    vi.stubEnv('NODE_ENV', 'production');
    const output = vi.mocked(console.log);
    const row = { get amount() { throw new Error('Must not inspect'); } };
    expect(() => logCurrencyEvidence('ledger accepted', [row])).not.toThrow();
    expect(output).not.toHaveBeenCalled();
    vi.stubEnv(flag, 'true');
    logCurrencyEvidence('ledger accepted', [{ amount: 10 }]);
    expect(output).toHaveBeenCalledOnce();
  });
});
