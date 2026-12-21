'use client';

import { toast } from 'sonner';
import { useMemo } from 'react';
import { useBudgetStore } from '@/lib/store/budgetStore';
import { Button } from '@/components/ui/button';
import { format } from 'date-fns';
import { useRouter } from 'next/navigation';
import { AlertTriangle } from 'lucide-react';
import { getApplicableNotification, getNotificationLabels } from '@/lib/budget/notificationLogic';
import { budgetMonthDate } from '@/lib/budget/budgetMonth';
import { useLocalCalendarDay } from '@/lib/useLocalCalendarDay';

export function BudgetNotificationBanner() {
  const router = useRouter();
  const periods = useBudgetStore((s) => s.periods);
  const notifications = useBudgetStore((s) => s.notifications);
  const dismissNotification = useBudgetStore((s) => s.dismissNotification);
  const today = useLocalCalendarDay();

  const notification = useMemo(() => {
    if (!today) return null;
    const currentMonth = format(today, 'yyyy-MM');
    const nextMonth = format(
      new Date(today.getFullYear(), today.getMonth() + 1, 1),
      'yyyy-MM'
    );

    return getApplicableNotification({
      today,
      currentMonth,
      nextMonth,
      hasCurrentMonthBudget: currentMonth in periods,
      hasNextMonthBudget: nextMonth in periods,
      dismissedNoBudget: notifications.dismissedNoBudget,
      dismissedEOM: notifications.dismissedEOM,
    });
  }, [today, notifications.dismissedEOM, notifications.dismissedNoBudget, periods]);

  if (!notification) return null;

  const handleAction = () => {
    router.push(`/budget?tab=plan&month=${notification.month}`);
  };

  const handleDismiss = () => {
    try {
      dismissNotification(notification.type, notification.month);
    } catch {
      toast.error('Couldn’t dismiss the budget reminder. Please try again.');
    }
  };

  const monthLabel = format(budgetMonthDate(notification.month), 'MMMM yyyy');
  const { message, actionLabel, dismissLabel } = getNotificationLabels(notification, monthLabel);

  return (
    <div className="flex items-center justify-between gap-4 p-3 rounded-lg border border-yellow-500/20 bg-yellow-500/5 mb-4">
      <div className="flex items-center gap-3">
        <AlertTriangle className="h-4 w-4 text-yellow-500 shrink-0" />
        <span className="text-sm text-yellow-200">{message}</span>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <Button size="sm" variant="outline" onClick={handleDismiss} className="text-muted-foreground">
          {dismissLabel}
        </Button>
        <Button size="sm" onClick={handleAction} className="bg-yellow-600 hover:bg-yellow-700 text-white">
          {actionLabel}
        </Button>
      </div>
    </div>
  );
}
