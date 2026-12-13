import { moneyIssue } from '@/lib/analytics/monetaryPresentation';
import type { MonetaryInputReadiness } from '@/lib/analytics';

export function MonetaryNotice({ readiness }: { readiness: MonetaryInputReadiness }) {
  const message = moneyIssue(readiness);
  return message ? <p role="status" className="text-sm text-muted-foreground">{message}</p> : null;
}
