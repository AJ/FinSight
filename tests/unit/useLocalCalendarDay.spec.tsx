import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useLocalCalendarDay } from '@/lib/useLocalCalendarDay';

afterEach(() => { cleanup(); vi.useRealTimers(); });

it('shares one timer, advances the local calendar day and removes it after the final subscriber leaves', () => {
  vi.useFakeTimers({ now: new Date(2026, 9, 26, 23, 59) });
  const a = renderHook(useLocalCalendarDay);
  const b = renderHook(useLocalCalendarDay);
  expect(a.result.current).toEqual(new Date(2026, 9, 26));
  expect(vi.getTimerCount()).toBe(1);
  act(() => vi.advanceTimersByTime(120000));
  expect(a.result.current).toEqual(new Date(2026, 9, 27));
  expect(b.result.current).toEqual(new Date(2026, 9, 27));
  a.unmount();
  expect(vi.getTimerCount()).toBe(1);
  b.unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it('refreshes after a suspended clock resumes and keeps its snapshot stable within the same day', () => {
  vi.useFakeTimers({ now: new Date(2026, 9, 26, 12) });
  const view = renderHook(useLocalCalendarDay);
  const original = view.result.current;
  act(() => window.dispatchEvent(new Event('focus')));
  expect(view.result.current).toBe(original);
  vi.setSystemTime(new Date(2026, 9, 28, 13));
  act(() => window.dispatchEvent(new Event('focus')));
  expect(view.result.current).toEqual(new Date(2026, 9, 28));
});
