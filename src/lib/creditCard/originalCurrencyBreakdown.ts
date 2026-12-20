import { currencyScale, minorUnits, sumCurrency } from '@/lib/currencyPrecision';
import { SourceType, type Currency, type Transaction } from '@/types';
import { rolesOf, spendingContributionOf, resolveAccountCurrency } from '@/lib/analytics';
import { monetaryRows, CATEGORY_SPENDING_ROLES, transactionMoney } from '@/lib/analytics/monetaryPresentation';
import { isKnownAmount, sumKnownAmounts, type AmountCoverage } from '@/lib/statements/amountCoverage';

export interface OriginalCurrencyGroup {
  key: string;
  currency: Currency | null;
  original: AmountCoverage;
  billedAmount: number | null;
  billedReadiness: ReturnType<typeof transactionMoney>;
  transactionCount: number;
}

/** Input is the selected calendar-period rows; no exchange rates or inferred foreign amounts. */
export function prepareOriginalCurrencyBreakdown(transactions: readonly Transaction[], base: Currency) {
  const selected = monetaryRows(transactions, CATEGORY_SPENDING_ROLES, SourceType.CreditCard)
    .filter(row => row.isInternational);
  const buckets = new Map<string, { currency: Currency | null; rows: Transaction[] }>();
  for (const row of selected) {
    // Original currency has no base-currency fallback: its units must be recorded.
    const resolution = resolveAccountCurrency(row.originalCurrency);
    const currency = resolution.status === 'resolved' ? resolution.currency : null;
    const key = currency?.code ?? '__unknown';
    const bucket = buckets.get(key) ?? { currency, rows: [] };
    bucket.rows.push(row);
    buckets.set(key, bucket);
  }
  const groups: OriginalCurrencyGroup[] = [...buckets].map(([key, { currency, rows }]) => {
    const billedReadiness = transactionMoney(rows, base);
    const scale = currency ? currencyScale(currency.code) : 1;
    const original = sumKnownAmounts(rows.map(row => ({ id: row.id,
      amount: currency && isKnownAmount(row.originalAmount)
        ? minorUnits((rolesOf(row).includes('spendOffset') ? -1 : 1) * Math.abs(row.originalAmount), scale)
        : undefined })));
    return { key, currency, transactionCount: rows.length, billedReadiness,
      billedAmount: billedNet(rows, billedReadiness),
      original: { ...original, value: original.value === null ? null : original.value / scale },
    };
  }).sort((a, b) => a.currency === null ? 1 : b.currency === null ? -1 : a.key.localeCompare(b.key));
  const billedReadiness = transactionMoney(selected, base);
  return { groups, transactionCount: selected.length, billedReadiness,
    billedAmount: billedNet(selected, billedReadiness) };
}

function billedNet(rows: readonly Transaction[], state: ReturnType<typeof transactionMoney>) {
  if (state.status === 'empty') return 0;
  if (state.status === 'blocked') return null;
  return sumCurrency(rows, state.currency.code, row => {
    const { grossSpend, spendRefunds } = spendingContributionOf(row);
    return grossSpend - spendRefunds;
  });
}
