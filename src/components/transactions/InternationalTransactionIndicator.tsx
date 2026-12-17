import { createCurrencyDecimalFormatter } from '@/lib/currencyPrecision';
import { Globe } from 'lucide-react';
import type { Transaction } from '@/types';

export function InternationalTransactionIndicator({ transaction }: { transaction: Transaction }) {
  if (!transaction.isInternational) return null;

  const { originalAmount, originalCurrency } = transaction;
  const hasOriginalCharge = typeof originalAmount === 'number' && Number.isFinite(originalAmount) && originalCurrency;
  return (
    <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
      <Globe className="size-3 shrink-0" aria-hidden="true" />
      {hasOriginalCharge ? (
        <>
          <span className="sr-only">International transaction</span>
          <span>{createCurrencyDecimalFormatter(originalCurrency.code)(originalAmount)} {originalCurrency.code}</span>
        </>
      ) : 'International'}
    </span>
  );
}
