import { describe, it, expect } from 'vitest';
import { getApplicableNotification, getNotificationLabels } from '@/lib/budget/notificationLogic';

describe('getApplicableNotification', () => {
  const may2026 = '2026-05';
  const apr2026 = '2026-04';

  it('returns null when current month has a budget and it is not the 28th', () => {
    const result = getApplicableNotification({
      today: new Date(2026, 3, 15),
      currentMonth: apr2026,
      nextMonth: may2026,
      hasCurrentMonthBudget: true,
      hasNextMonthBudget: false,
      dismissedNoBudget: null,
      dismissedEOM: null,
    });
    expect(result).toBeNull();
  });

  it('returns "no budget" banner when no budget for current month (before 28th)', () => {
    const result = getApplicableNotification({
      today: new Date(2026, 3, 15),
      currentMonth: apr2026,
      nextMonth: may2026,
      hasCurrentMonthBudget: false,
      hasNextMonthBudget: false,
      dismissedNoBudget: null,
      dismissedEOM: null,
    });
    expect(result).toEqual({ type: 'noBudget', month: apr2026 });
  });

  it('returns null when "no budget" was already dismissed for this month', () => {
    const result = getApplicableNotification({
      today: new Date(2026, 3, 15),
      currentMonth: apr2026,
      nextMonth: may2026,
      hasCurrentMonthBudget: false,
      hasNextMonthBudget: false,
      dismissedNoBudget: apr2026,
      dismissedEOM: null,
    });
    expect(result).toBeNull();
  });

  it('waits until local midnight before showing the next-month reminder', () => {
    const state = {
      currentMonth: apr2026, nextMonth: may2026, hasCurrentMonthBudget: true,
      hasNextMonthBudget: false, dismissedNoBudget: null, dismissedEOM: null,
    };
    expect(getApplicableNotification({ ...state, today: new Date(2026, 3, 27, 23, 59, 59) })).toBeNull();
    expect(getApplicableNotification({ ...state, today: new Date(2026, 3, 28) }))
      .toEqual({ type: 'eom', month: may2026 });
  });

  it('returns EOM reminder on 28th when no budget for next month', () => {
    const result = getApplicableNotification({
      today: new Date(2026, 3, 28),
      currentMonth: apr2026,
      nextMonth: may2026,
      hasCurrentMonthBudget: true,
      hasNextMonthBudget: false,
      dismissedNoBudget: null,
      dismissedEOM: null,
    });
    expect(result).toEqual({ type: 'eom', month: may2026 });
  });

  it('EOM reminder supersedes "no budget" banner (both apply)', () => {
    const result = getApplicableNotification({
      today: new Date(2026, 3, 28),
      currentMonth: apr2026,
      nextMonth: may2026,
      hasCurrentMonthBudget: false,
      hasNextMonthBudget: false,
      dismissedNoBudget: null,
      dismissedEOM: null,
    });
    expect(result).toEqual({ type: 'eom', month: may2026 });
  });

  it('falls through to "no budget" when EOM was dismissed', () => {
    const result = getApplicableNotification({
      today: new Date(2026, 3, 28),
      currentMonth: apr2026,
      nextMonth: may2026,
      hasCurrentMonthBudget: false,
      hasNextMonthBudget: false,
      dismissedNoBudget: null,
      dismissedEOM: may2026,
    });
    expect(result).toEqual({ type: 'noBudget', month: apr2026 });
  });

  it('returns null when both dismissed', () => {
    const result = getApplicableNotification({
      today: new Date(2026, 3, 28),
      currentMonth: apr2026,
      nextMonth: may2026,
      hasCurrentMonthBudget: false,
      hasNextMonthBudget: false,
      dismissedNoBudget: apr2026,
      dismissedEOM: may2026,
    });
    expect(result).toBeNull();
  });

  it('returns null when next month has budget (on the 28th)', () => {
    const result = getApplicableNotification({
      today: new Date(2026, 3, 28),
      currentMonth: apr2026,
      nextMonth: may2026,
      hasCurrentMonthBudget: true,
      hasNextMonthBudget: true,
      dismissedNoBudget: null,
      dismissedEOM: null,
    });
    expect(result).toBeNull();
  });
});

describe('getNotificationLabels', () => {
  it('returns "no budget" labels', () => {
    const labels = getNotificationLabels({ type: 'noBudget', month: '2026-04' }, 'April 2026');
    expect(labels.message).toContain('No budget for April 2026');
    expect(labels.actionLabel).toBe('Set one up');
    expect(labels.dismissLabel).toBe('Dismiss');
  });

  it('returns "eom" labels', () => {
    const labels = getNotificationLabels({ type: 'eom', month: '2026-05' }, 'May 2026');
    expect(labels.message).toContain('New month starting soon');
    expect(labels.message).toContain('May 2026');
    expect(labels.actionLabel).toBe('Plan now');
    expect(labels.dismissLabel).toBe('Remind me later');
  });
});
