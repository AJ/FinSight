"use client";

import { useMemo, useSyncExternalStore } from 'react';

const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;

function readDay(): number {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

function schedule(): void {
  if (timer !== undefined) clearTimeout(timer);
  const now = new Date();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  timer = setTimeout(refresh, Math.max(1, tomorrow.getTime() - now.getTime()));
}

function refresh(): void {
  for (const notify of listeners) notify();
  schedule();
}

function onVisibilityChange(): void {
  if (document.visibilityState === 'visible') refresh();
}

function subscribe(notify: () => void): () => void {
  listeners.add(notify);
  if (listeners.size === 1) {
    schedule();
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', refresh);
  }
  return () => {
    listeners.delete(notify);
    if (listeners.size === 0) {
      clearTimeout(timer);
      timer = undefined;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', refresh);
    }
  };
}

/** One shared midnight timer; the primitive snapshot stays stable within a day. */
export function useLocalCalendarDay(): Date | undefined {
  const day = useSyncExternalStore(subscribe, readDay, () => null);
  return useMemo(() => day === null ? undefined : new Date(day), [day]);
}
