import { checkMonetaryInputs, type MonetaryInputReadiness } from '@/lib/analytics';
import { transactionMoney } from '@/lib/analytics/monetaryPresentation';
import type { RecurringPayment } from '@/lib/recurring';
import type { Currency, Transaction } from '@/types';

/** Resolve each card independently. Only active payments contribute to the monthly total. */
export function recurringSummaryMoney(payments: RecurringPayment[], transactions: Transaction[], base: Currency) {
  const byId = new Map(transactions.map(row => [row.id, row]));
  const byPayment = new Map<RecurringPayment, MonetaryInputReadiness>();
  const entries = [];
  let blocked: MonetaryInputReadiness | undefined;
  for (const payment of payments) {
    const linked = payment.transactionIds.flatMap(id => byId.has(id) ? [byId.get(id)!] : []);
    const units = transactionMoney(linked, base);
    const entry = { id: payment.id, amount: payment.amount, currency: units.status === 'ready' ? units.currency : undefined };
    // A saved payment without linked history keeps the existing base-currency fallback.
    const readiness = units.status === 'blocked' ? units : checkMonetaryInputs([entry], base);
    byPayment.set(payment, readiness);
    if (!payment.isActive) continue;
    if (readiness.status === 'blocked') blocked ??= readiness;
    entries.push(entry);
  }
  return { total: blocked ?? checkMonetaryInputs(entries, base), byPayment };
}
