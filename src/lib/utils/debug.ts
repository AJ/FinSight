/** Source of a Console event. Keep statement and model data in the arguments. */
interface DebugOrigin {
  file: string;
  method: string;
  sensitive?: boolean;
}

// Next.js supplies the browser setting at build time. DEBUG_LOGGING is server-only.
export const sensitiveLoggingEnabled = () => process.env.DEBUG_LOGGING === 'true'
  || process.env.SENSITIVE_DEBUG_LOGGING === 'true';

function write(level: 'log' | 'warn' | 'error', origin: DebugOrigin, args: unknown[], forceSensitive = false): void {
  // An untyped or incomplete caller must never fall back to printing the payload.
  if (!origin || typeof origin.file !== 'string' || !origin.file.trim()
    || typeof origin.method !== 'string' || !origin.method.trim()
    || (origin.sensitive !== undefined && typeof origin.sensitive !== 'boolean')) {
    console.error('Invalid logging origin. Event details withheld.');
    return;
  }

  const detailed = sensitiveLoggingEnabled();
  if (!detailed && (forceSensitive || origin.sensitive)) {
    if (level === 'error') {
      console.error(`[${origin.file}:${origin.method}]`, 'Error details withheld; sensitive logging is disabled.');
    }
    return;
  }
  if (level === 'error' || detailed || process.env.NODE_ENV === 'development') {
    console[level](`[${origin.file}:${origin.method}]`, ...args);
  }
}

export function debugLog(origin: DebugOrigin, ...args: unknown[]): void {
  write('log', origin, args);
}

export function debugWarn(origin: DebugOrigin, ...args: unknown[]): void {
  write('warn', origin, args);
}

export function debugError(origin: DebugOrigin, ...args: unknown[]): void {
  write('error', origin, args);
}

export function debugSensitive(origin: DebugOrigin, ...args: unknown[]): void {
  write('log', origin, args, true);
}
