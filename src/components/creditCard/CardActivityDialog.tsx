"use client";
import { sumChecked } from './spendingAggregation';

import type { ReactNode } from 'react';
import { Info, X } from 'lucide-react';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { getCategoryDisplay } from '@/components/transactions/CategoryBadge';
import type { Currency } from '@/types';
import type { MonetaryInputReadiness } from '@/lib/analytics';
import type { CardDetails } from './cardActivityDetails';
import { formatCheckedMoney, moneyIssue } from '@/lib/analytics/monetaryPresentation';

const activityLabels: Record<string, string> = {
  spending: 'Spending', taxes: 'Taxes', bankCharges: 'Bank fees / charges',
  billPayment: 'Bill payments', refund: 'Refunds', cashback: 'Cashback',
  adjustment: 'Adjustments', remaining: 'Other activity', unclassified: 'Unclassified activity',
};

function AmountRow({ label, amount }: { label: ReactNode; amount: string }) {
  return <div className="flex items-start justify-between gap-4 text-sm">
    <span className="min-w-0 break-words">{label}</span>
    <span className="shrink-0 font-mono tabular-nums">{amount}</span>
  </div>;
}

function ReadinessNotice({ readiness }: { readiness: MonetaryInputReadiness }) {
  const explanation = moneyIssue(readiness);
  return explanation ? <p className="text-sm text-muted-foreground" role="status">{explanation}</p> : null;
}

function ActivityColumn({ card, direction, currency }: {
  card: CardDetails; direction: 'debit' | 'credit'; currency: Currency;
}) {
  const isDebit = direction === 'debit';
  const groups = isDebit ? card.activity.debits : card.activity.credits;
  const readiness = isDebit ? card.debitReadiness : card.creditReadiness;
  const total = isDebit ? card.activity.totalDebits : card.activity.totalCredits;
  const count = Object.values(groups).reduce((sum, group) => sum + group.count, 0);
  return <section aria-label={isDebit ? 'Debits' : 'Credits'} className="min-w-0 space-y-4 rounded-lg border bg-muted/20 p-4">
    <div>
      <h4 className="text-sm text-muted-foreground">{isDebit ? 'Debits' : 'Credits'} · {count} transaction{count === 1 ? '' : 's'}</h4>
      {(count > 0 || card.billedCurrency) && <p className="mt-2 text-2xl font-semibold tabular-nums break-words">
        {formatCheckedMoney(total, readiness, card.billedCurrency ?? currency)}
      </p>}
    </div>
    <ReadinessNotice readiness={readiness} />
    <div className="space-y-3 border-t pt-4">
      {Object.entries(groups).filter(([, group]) => group.count > 0).map(([name, group]) => {
        const units = card.groupMoney.get(`${direction}:${name}`);
        return <div key={name} className="space-y-1">
          <AmountRow label={`${activityLabels[name]} (${group.count})`}
            amount={units ? formatCheckedMoney(group.amount, units, currency) : 'Not available'} />
          {units && <ReadinessNotice readiness={units} />}
        </div>;
      })}
      {count === 0 && <p className="text-sm text-muted-foreground">No recorded {isDebit ? 'debits' : 'credits'}</p>}
    </div>
  </section>;
}

/** Radix owns focus containment, dismissal and return focus to this card's trigger. */
export function CardActivityDialog({ card, currency, periodLabel, children }: {
  card: CardDetails; currency: Currency; periodLabel: string; children: ReactNode;
}) {
  const money = (amount: number, readiness: MonetaryInputReadiness, empty: string) =>
    readiness.status === 'empty' && !card.billedCurrency
      ? empty : formatCheckedMoney(amount, readiness, card.billedCurrency ?? currency);
  const subtotal = sumChecked(card.categories, card.categorySubtotalReadiness, category => category.amount);
  return <Dialog>
    <DialogTrigger asChild>{children}</DialogTrigger>
    <DialogContent showCloseButton={false} className="flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl">
      <DialogHeader className="shrink-0 border-b p-6 pr-20 text-left">
        <DialogTitle className="break-words text-xl">{card.label}</DialogTitle>
        <DialogDescription>{periodLabel} · Card details</DialogDescription>
      </DialogHeader>
      <DialogClose aria-label="Close card details" className="absolute right-3 top-3 inline-flex size-11 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <X className="size-5" aria-hidden="true" />
      </DialogClose>
      <div role="region" aria-label="Card details" tabIndex={0}
        className="min-h-0 space-y-6 overflow-y-auto p-6 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        <div className="flex flex-wrap items-end justify-between gap-3 border-b pb-6">
          <div><p className="text-sm text-muted-foreground">Net spending</p>
            <p className="mt-2 text-3xl font-semibold tabular-nums break-words">{money(card.amount, card.spendingReadiness, 'No recorded spending')}</p></div>
          <p className="text-sm text-muted-foreground">{card.transactionCount} spending transaction{card.transactionCount === 1 ? '' : 's'}</p>
        </div>
        <ReadinessNotice readiness={card.spendingReadiness} />
        {card.key === '__unknown_card' && <p className="text-sm text-muted-foreground">These rows lack a saved card identity and may belong to more than one card.</p>}
        <section aria-label="Spending breakdown" className="space-y-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-base font-semibold">Spending breakdown</h3>
            <p className="text-sm text-muted-foreground">Categories after refunds</p>
          </div>
          {card.transactionCount === 0 ? <p className="text-sm text-muted-foreground">No recorded spending</p> : <>
            <ul aria-label={`Categories for ${card.label}`} className="space-y-3">
              {card.categories.map(({ id, amount, readiness }) =>
                <li key={id} className="space-y-1">
                  <AmountRow label={getCategoryDisplay(id).name} amount={formatCheckedMoney(amount, readiness, currency)} />
                  <ReadinessNotice readiness={readiness} />
                </li>)}
            </ul>
            <div className="space-y-3 border-t pt-4">
              <AmountRow label="Subtotal" amount={money(subtotal, card.categorySubtotalReadiness, 'No recorded purchases or refunds')} />
              <ReadinessNotice readiness={card.categorySubtotalReadiness} />
              <AmountRow label="Cashback deducted" amount={money(card.cashback, card.cashbackReadiness, 'No recorded cashback')} />
              <ReadinessNotice readiness={card.cashbackReadiness} />
            </div>
          </>}
        </section>
        <section aria-label="All activity" className="space-y-4 border-t pt-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1"><h3 className="text-base font-semibold">All activity</h3>
              <TooltipProvider><Tooltip><TooltipTrigger asChild>
                <button type="button" aria-label="About card activity" className="inline-flex size-11 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"><Info className="size-4" aria-hidden="true" /></button>
              </TooltipTrigger><TooltipContent>Recorded card debits and credits include bill payments and adjustments. These totals are not net spending, bank cash flow or outstanding debt.</TooltipContent></Tooltip></TooltipProvider>
            </div>
            <p className="text-sm text-muted-foreground">{card.activity.count} transaction{card.activity.count === 1 ? '' : 's'}</p>
          </div>
          {card.activity.invalidTypeCount > 0 && (
            <p role="status" className="text-sm text-amber-600 dark:text-amber-400">
              {card.activity.invalidTypeCount === 1 ? '1 transaction was' : `${card.activity.invalidTypeCount} transactions were`} excluded
              from both totals because the debit or credit type is unknown.
            </p>
          )}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <ActivityColumn card={card} direction="debit" currency={currency} />
            <ActivityColumn card={card} direction="credit" currency={currency} />
          </div>
        </section>
      </div>
    </DialogContent>
  </Dialog>;
}
