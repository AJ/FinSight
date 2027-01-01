import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { debugError, debugLog, debugSensitive, debugWarn, sensitiveLoggingEnabled } from '@/lib/utils/debug';

const origin = { file: 'lib/example.ts', method: 'extract' };
const prefix = '[lib/example.ts:extract]';
const sensitive = { ...origin, sensitive: true };
const payload = { merchant: 'Private merchant', amount: 900 };

beforeEach(() => {
  vi.stubEnv('DEBUG_LOGGING', undefined);
  vi.stubEnv('SENSITIVE_DEBUG_LOGGING', undefined);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe.each(['development', 'production'] as const)('%s logging', mode => {
  it.each([
    { server: undefined, detailed: undefined, enabled: false },
    { server: 'false', detailed: 'false', enabled: false },
    { server: 'true', detailed: 'false', enabled: true },
    { server: 'false', detailed: 'true', enabled: true },
    { server: 'true', detailed: 'true', enabled: true },
  ])('server=$server, detailed=$detailed', ({ server, detailed, enabled }) => {
    vi.stubEnv('NODE_ENV', mode);
    vi.stubEnv('DEBUG_LOGGING', server);
    vi.stubEnv('SENSITIVE_DEBUG_LOGGING', detailed);
    expect(sensitiveLoggingEnabled()).toBe(enabled);
    const error = new Error('retry limit');
    debugLog(origin, 'started', { attempt: 1 });
    debugWarn(origin, 'retry', error);
    debugError(origin, 'failed', error);
    debugSensitive(origin, 'model reply', payload);
    debugLog(sensitive, 'statement', payload);
    debugWarn(sensitive, 'invalid amount', payload);
    debugError(sensitive, 'invalid reply', payload);

    const routine = mode === 'development' || enabled;
    expect(vi.mocked(console.log).mock.calls).toEqual([
      ...(routine ? [[prefix, 'started', { attempt: 1 }]] : []),
      ...(enabled ? [[prefix, 'model reply', payload], [prefix, 'statement', payload]] : []),
    ]);
    expect(vi.mocked(console.warn).mock.calls).toEqual([
      ...(routine ? [[prefix, 'retry', error]] : []),
      ...(enabled ? [[prefix, 'invalid amount', payload]] : []),
    ]);
    expect(vi.mocked(console.error).mock.calls).toEqual([
      [prefix, 'failed', error],
      enabled ? [prefix, 'invalid reply', payload] : [prefix, 'Error details withheld; sensitive logging is disabled.'],
    ]);
  });

  it.each([null, 'old stage', { file: 'x', sensitive: true }, { method: 'x', sensitive: true },
    { ...sensitive, method: ' ' }, { ...sensitive, file: 42 }, { ...origin, sensitive: 'true' }])
  ('withholds all arguments from a malformed caller (%j)', invalid => {
    vi.stubEnv('NODE_ENV', mode);
    // Simulate an untyped caller without bypassing the typed interface in application code.
    for (const log of [debugLog, debugWarn, debugError, debugSensitive]) {
      Reflect.apply(log, undefined, [invalid, 'private event', payload]);
    }
    expect(console.log).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
    expect(vi.mocked(console.error).mock.calls).toEqual(
      Array(4).fill(['Invalid logging origin. Event details withheld.']));
  });
});
