import type { Currency } from '@/types';
import type { ProgressEntry } from './progressCalculation';
import { getCategoryDisplay } from '@/components/transactions/CategoryBadge';
import { formatCurrency } from '@/lib/currencyFormatter';

export interface Highlight {
  categoryId: string;
  type: 'fully-used' | 'over-budget' | 'warning' | 'on-track';
  text: string;
  dotColor: string;
}

export function buildHighlights(progress: ProgressEntry[], currency: Currency): Highlight[] {
  const overBudget: Highlight[] = [];
  const full: Highlight[] = [];
  const warning: Highlight[] = [];
  const onTrack: (Highlight & { budgeted: number })[] = [];

  for (const p of progress) {
    if (p.budgeted <= 0 || p.status === 'not-set') continue;
    const name = getCategoryDisplay(p.categoryId).name;

    if (p.status === 'over-budget') {
      overBudget.push({
        categoryId: p.categoryId,
        type: 'over-budget',
        text: `${name} exceeded budget by ${formatCurrency(-p.remaining, currency, false)}`,
        dotColor: 'bg-red-500',
      });
    } else if (p.status === 'fully-used') {
      full.push({ categoryId: p.categoryId, type: p.status,
        text: `${name} has used the full budget`, dotColor: 'bg-blue-500' });
    } else {
      const isWarning = p.status === 'warning';
      const percentage = isWarning && p.percentUsed >= 100 ? '<100%'
        : !isWarning && p.percentUsed >= 80 ? '<80%'
        : p.spent > 0 && p.percentUsed === 0 ? '<0.1%' : `${p.percentUsed}%`;
      const text = p.spent < 0
        ? `${name} received ${formatCurrency(-p.spent, currency, false)} more in refunds than purchases`
        : `${name}: ${percentage} of budget used`;
      const item = { categoryId: p.categoryId, type: p.status, text,
        dotColor: isWarning ? 'bg-yellow-500' : 'bg-green-500' };
      if (isWarning) warning.push(item);
      else onTrack.push({ ...item, budgeted: p.budgeted });
    }
  }
  onTrack.sort((a, b) => b.budgeted - a.budgeted);
  return [...overBudget, ...full, ...warning, ...onTrack].slice(0, 3);
}
