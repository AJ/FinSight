'use client';

import { useMemo, type ReactNode } from 'react';
import { ChevronRight, ReceiptText } from 'lucide-react';
import { format } from 'date-fns';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { computeCardFeeActivity, type Period } from '@/lib/analytics';
import { formatCheckedMoney, moneyIssue, transactionMoney } from '@/lib/analytics/monetaryPresentation';
import { isKnownAmount } from '@/lib/statements/amountCoverage';
import { statementDateEvidence, describeDateEvidence } from '@/lib/statements/statementDates';
import { identityText } from '@/lib/statements/identity';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { useLocalCalendarDay } from '@/lib/useLocalCalendarDay';
import { formatCurrency } from '@/lib/currencyFormatter';
import { formatSubType } from '@/models/Transaction';
import type { Currency, Transaction } from '@/types';
import type { CreditCardStatement } from '@/types/creditCard';
import { cardIdentityOf } from './spendingAggregation';

function DetailDialog({ title, periodLabel, trigger, children }: {
  title: string; periodLabel: string; trigger: ReactNode; children: ReactNode;
}) {
  return <Dialog>
    <DialogTrigger asChild>{trigger}</DialogTrigger>
    <DialogContent className="flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
      <DialogHeader className="shrink-0 border-b p-6 pr-16 text-left">
        <DialogTitle className="break-words">{title}</DialogTitle>
        <DialogDescription>{periodLabel}</DialogDescription>
      </DialogHeader>
      <div className="min-h-0 space-y-5 overflow-y-auto p-6">{children}</div>
    </DialogContent>
  </Dialog>;
}

function TransactionRows({ rows, currency }: { rows: Transaction[]; currency: Currency }) {
  return <table className="w-full table-fixed text-sm">
    <thead><tr className="border-b text-xs text-muted-foreground">
      <th scope="col" className="w-[22%] py-2 pr-3 text-left font-normal">Date</th>
      <th scope="col" className="py-2 pr-3 text-left font-normal">Saved description</th>
      <th scope="col" className="w-[27%] py-2 text-right font-normal">Amount</th>
    </tr></thead>
    <tbody>{[...rows].sort((a, b) => a.date.getTime() - b.date.getTime() || a.id.localeCompare(b.id))
      .map(row => <tr key={row.id} className="border-b last:border-0">
        <td className="py-3 pr-3 align-top text-xs text-muted-foreground">{format(row.date, 'd MMM yyyy')}</td>
        <td className="break-words py-3 pr-3 align-top [overflow-wrap:anywhere]">{row.description}
          <span className="mt-1 block text-xs text-muted-foreground">{formatSubType(row.transactionSubType ?? '')} · {row.isDebit ? 'Debit' : 'Credit'}</span>
        </td>
        <td className="break-words py-3 text-right align-top font-mono tabular-nums">{formatCheckedMoney(
          row.isDebit ? Math.abs(row.amount) : -Math.abs(row.amount), transactionMoney([row], currency), currency)}</td>
      </tr>)}</tbody>
  </table>;
}

/** Recorded classifications only: no fee taxonomy, tax matching or statement/transaction reconciliation. */
export function CardFeesAndCharges({ transactions, statements, period, periodLabel }: {
  transactions: Transaction[]; statements: CreditCardStatement[]; period: Period | null; periodLabel: string;
}) {
  const currency = useSettingsStore(state => state.currency);
  const day = useLocalCalendarDay();
  const activity = useMemo(() => period ? computeCardFeeActivity(transactions, period) : null, [transactions, period]);
  const cards = useMemo(() => {
    if (!activity || !period) return [];
    const groups = new Map<string, { key: string; label: string; rows: Transaction[]; taxes: Transaction[] }>();
    for (const row of activity.feeRows) {
      const identity = cardIdentityOf(row);
      const group = groups.get(identity.key) ?? { ...identity, rows: [], taxes: [] };
      group.rows.push(row);
      groups.set(identity.key, group);
    }
    for (const row of activity.taxRows) groups.get(cardIdentityOf(row).key)?.taxes.push(row);
    return [...groups.values()].map(group => ({ ...group, activity: computeCardFeeActivity(group.rows, period) }));
  }, [activity, period]);
  const figureData = useMemo(() => {
    if (!period || !day) return { entries: [], undated: 0 };
    const now = new Date();
    let undated = 0;
    const entries = statements.flatMap(statement => {
      const evidence = statementDateEvidence(statement);
      if (!evidence.date) { undated++; return []; }
      return evidence.date >= period.start && evidence.date <= period.end && evidence.date <= now
        ? [{ statement, evidence, date: evidence.date }] : [];
    }).sort((a, b) => a.date.getTime() - b.date.getTime() || a.statement.id.localeCompare(b.statement.id));
    return { entries, undated };
  }, [statements, period, day]);

  if (!period || !activity) return null;
  const readiness = transactionMoney(activity.feeRows, currency);
  return <Card>
    <CardHeader><CardTitle className="flex items-center gap-2 text-base"><ReceiptText className="size-4 text-primary" />Card Fees &amp; Charges</CardTitle></CardHeader>
    <CardContent className="space-y-4">
      {activity.feeRows.length ? <>
        <div>
          <p className="text-sm text-muted-foreground">Net fee / charge transactions</p>
          <p className="mt-1 text-2xl font-semibold tabular-nums" role="status" aria-label="Net fee and charge transactions">{formatCheckedMoney(activity.net, readiness, currency)}</p>
          <p className="mt-1 text-xs text-muted-foreground">Based on saved classifications.</p>
          {readiness.status === 'blocked' && <p className="mt-2 text-sm text-warning">Combined total unavailable. Open card details.</p>}
        </div>
        <div className="divide-y border-y">{cards.map(card => {
          const units = transactionMoney(card.rows, currency);
          // An empty side has no currency of its own. Use the card's billed
          // currency when known, but check each side separately for mixed cards.
          const sideUnits = (debit: boolean) => units.status === 'ready'
            ? units
            : transactionMoney(card.rows.filter(row => row.isDebit === debit), currency);
          return <DetailDialog key={card.key} title={card.label} periodLabel={periodLabel}
            trigger={<button type="button" aria-label={`View charges for ${card.label}`}
              className="flex min-h-11 w-full items-center justify-between gap-4 rounded px-1 py-4 text-left hover:bg-muted/30">
              <span className="min-w-0 break-words text-sm font-medium">{card.label}
                {card.activity.credits > 0 && <span className="mt-1 block text-xs font-normal text-muted-foreground">Includes credit entries</span>}
              </span>
              <span className="flex shrink-0 items-center gap-2"><span className="font-mono text-sm tabular-nums">{formatCheckedMoney(card.activity.net, units, currency)}</span><ChevronRight className="size-4 text-muted-foreground" /></span>
            </button>}>
            <div className="flex flex-wrap items-center justify-between gap-3 border-b pb-4">
              <span className="text-sm text-muted-foreground">Net fee / charge transactions</span>
              <span className="text-xl font-semibold tabular-nums">{formatCheckedMoney(card.activity.net, units, currency)}</span>
            </div>
            <p className="text-xs text-muted-foreground">Saved descriptions and classifications.</p>
            {moneyIssue(units) && <p role="status" className="text-sm text-warning">{moneyIssue(units)}</p>}
            {card.key === '__unknown_card' && <p className="text-sm text-muted-foreground">Entries lack a saved card identity and may belong to multiple cards.</p>}
            <TransactionRows rows={card.rows} currency={currency} />
            <dl className="grid grid-cols-3 gap-3 border-t pt-4 text-sm">
              <div><dt className="text-muted-foreground">Debits</dt><dd className="mt-1 break-words font-mono tabular-nums">{formatCheckedMoney(card.activity.debits, sideUnits(true), currency)}</dd></div>
              <div><dt className="text-muted-foreground">Credits</dt><dd className="mt-1 break-words font-mono tabular-nums">{formatCheckedMoney(card.activity.credits, sideUnits(false), currency)}</dd></div>
              <div className="text-right"><dt className="text-muted-foreground">Net</dt><dd className="mt-1 break-words font-mono tabular-nums">{formatCheckedMoney(card.activity.net, units, currency)}</dd></div>
            </dl>
            {card.taxes.length > 0 && <details className="border-t pt-4">
              <summary className="cursor-pointer text-sm">Tax transactions (unlinked)</summary>
              <p className="my-2 text-xs text-muted-foreground">Excluded from the fee total. No fee links recorded.</p>
              <TransactionRows rows={card.taxes} currency={currency} />
            </details>}
          </DetailDialog>;
        })}</div>
      </> : <p className="text-sm text-muted-foreground">No transactions classified as fees or charges.</p>}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">Taxes excluded · no fee links recorded</p>
        <DetailDialog title="Statement-reported figures" periodLabel={periodLabel}
          trigger={<Button type="button" variant="link" size="sm" className="px-0 text-xs">Statement figures</Button>}>
          <p className="text-sm text-muted-foreground">Separate from transaction totals; amounts may overlap.</p>
          {figureData.entries.length === 0 && <p className="text-sm text-muted-foreground">No statement figures in this period.</p>}
          {figureData.undated > 0 && <p className="text-sm text-muted-foreground">{figureData.undated} undated statement(s) excluded.</p>}
          {figureData.entries.map(({ statement, evidence }) => <section key={statement.id} className="space-y-2 border-t pt-4">
            <h3 className="text-sm font-semibold">{identityText(statement.cardIssuer)} ****{identityText(statement.cardLastFour)}</h3>
            <p className="text-xs text-muted-foreground">{describeDateEvidence(evidence)}</p>
            <dl className="grid grid-cols-2 gap-4 text-sm">
              <div><dt className="text-muted-foreground">Interest</dt><dd className="mt-1 font-mono tabular-nums">{isKnownAmount(statement.interestCharged) ? formatCurrency(statement.interestCharged, currency) : 'Not recorded'}</dd></div>
              <div><dt className="text-muted-foreground">Late fee</dt><dd className="mt-1 font-mono tabular-nums">{isKnownAmount(statement.lateFee) ? formatCurrency(statement.lateFee, currency) : 'Not recorded'}</dd></div>
            </dl>
          </section>)}
        </DetailDialog>
      </div>
    </CardContent>
  </Card>;
}
