import { rolesOf, spendingContributionOf } from '@/lib/analytics';
import type { Transaction } from '@/models/Transaction';

/** Budget use includes category spending/refunds and money put into the Investment category. */
export function isBudgetActivity(t: Transaction): boolean {
  const roles = rolesOf(t);
  return roles.includes('spend') || roles.includes('spendOffset') ||
    (t.category?.id === 'investment' && roles.includes('investment'));
}

export function budgetActivityContributionOf(t: Transaction): number {
  const roles = rolesOf(t);
  const { grossSpend, spendRefunds } = spendingContributionOf(t);
  return grossSpend - spendRefunds +
    (t.category?.id === 'investment' && roles.includes('investment') ? Math.abs(t.amount) : 0);
}
