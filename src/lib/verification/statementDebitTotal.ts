import { minorUnits } from '@/lib/currencyPrecision';
import type { CCSummary } from '@/lib/parsers/extractSummary';

type DebitSummary = Partial<Pick<CCSummary, 'purchasesAndCharges' | 'interestCharged' | 'lateFee' |
  'otherCharges' | 'financeCharges' | 'previousBalance' | 'paymentsReceived' | 'totalDue'>>;

// Resolve summary scope using ONLY the summary equation, never whichever
// candidate happens to match the transaction extraction being verified.
export function statementDebitTotal(meta: DebitSummary, scale: number): {
  amount?: number; issue?: string;
} {
  if (meta.purchasesAndCharges == null) return {};
  const units = (value: number) => minorUnits(value, scale);
  const purchases = units(meta.purchasesAndCharges);
  const itemized = units(meta.interestCharged ?? 0) + units(meta.lateFee ?? 0) + units(meta.otherCharges ?? 0);
  // A combined finance charge can repeat the itemized amounts. Never sum
  // both or use extracted transactions to decide which figure to trust.
  const combined = units(meta.financeCharges ?? 0);
  if (combined && itemized && combined !== itemized) {
    return { issue: 'The reported finance charge differs from the itemized charges. The debit-total comparison is unconfirmed.' };
  }
  const charges = combined || itemized;
  if (charges === 0) return { amount: meta.purchasesAndCharges };
  if (meta.previousBalance != null && meta.paymentsReceived != null && meta.totalDue != null) {
    const delta = units(meta.previousBalance) + purchases - units(meta.paymentsReceived) - units(meta.totalDue);
    const included = delta === 0;
    const additional = delta + charges === 0;
    if (included !== additional) return { amount: (included ? purchases : purchases + charges) / scale };
  }
  return { issue: 'Cannot determine whether the summary charges are included in Purchases & Charges. The debit-total comparison is unconfirmed.' };
}
