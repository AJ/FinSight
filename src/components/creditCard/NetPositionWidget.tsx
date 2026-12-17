"use client";

import { useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Wallet, Building2, CreditCard, AlertTriangle, Info } from "lucide-react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { useTransactionStore } from "@/lib/store/transactionStore";
import { useCreditCardStore } from "@/lib/store/creditCardStore";
import { useSettingsStore } from "@/lib/store/settingsStore";
import { formatCurrency } from "@/lib/currencyFormatter";
import { analyzeNetPosition, STALENESS_DAYS } from "@/lib/analytics";
import { format } from "date-fns";
import { useLocalCalendarDay } from '@/lib/useLocalCalendarDay';

// Give the label its own line when the card cannot fit a label, amount and details button.
const balanceRow = 'grid min-w-0 grid-cols-[minmax(0,1fr)_2.75rem] items-center gap-x-1 [&>:first-child]:col-span-full @min-[19rem]:grid-cols-[minmax(8rem,1fr)_fit-content(calc(100%_-_11.25rem))_2.75rem] @min-[19rem]:[&>:first-child]:col-span-1';

function DetailTooltip({ label, messages, warning = false, alignToAmount = false }: { label: string; messages: string[]; warning?: boolean; alignToAmount?: boolean }) {
  const [open, setOpen] = useState(false);
  const Icon = warning ? AlertTriangle : Info;
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild>
        <button type="button" aria-label={label} onClick={() => setOpen(value => !value)}
          className={`inline-flex h-11 w-11 shrink-0 justify-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${alignToAmount ? 'items-center [&>svg]:translate-y-2.5' : 'items-center'} ${warning ? 'text-amber-500' : 'text-muted-foreground hover:text-foreground'}`}>
          <Icon className="h-4 w-4" aria-hidden="true" />
        </button>
      </TooltipTrigger>
      <TooltipContent className="space-y-2 text-sm leading-relaxed">
        {messages.map(message => <p key={message}>{message}</p>)}
      </TooltipContent>
    </Tooltip>
  );
}

function BankIdentity({ label }: { label: string }) {
  const [open, setOpen] = useState(false);
  // Split only the central formatter's masked suffix; never expose the stored account number.
  const suffixStart = label.lastIndexOf(' · ****');
  const name = suffixStart >= 0 ? label.slice(0, suffixStart) : label.startsWith('****') ? '' : label;
  const suffix = suffixStart >= 0 ? label.slice(suffixStart) : name ? '' : label;
  return <Tooltip open={open} onOpenChange={setOpen}>
    <TooltipTrigger asChild>
      <button type="button" aria-label={`Bank account: ${label}`} onClick={() => setOpen(value => !value)}
        className="flex min-h-11 min-w-0 flex-1 items-center rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        {name && <span className="min-w-0 truncate">{name}</span>}
        {suffix && <span className="shrink-0 whitespace-pre">{suffix}</span>}
      </button>
    </TooltipTrigger>
    <TooltipContent className="max-w-xs break-words text-sm">{label}</TooltipContent>
  </Tooltip>;
}

/**
 * Net Position widget — bank balance minus unpaid credit-card debt. The number and every
 * data-quality signal behind it come from analyzeNetPosition; this component only formats and
 * renders. Warnings (stale bank balance, card statement lagging the bank, missing bank/card data)
 * are derived from the structured flags the analytics layer returns.
 */
export function NetPositionWidget() {
  const bankSummaries = useTransactionStore((state) => state.bankSummaries);
  const statements = useCreditCardStore((state) => state.statements);
  const currency = useSettingsStore((state) => state.currency);
  // Subscribe for midnight refresh, but evaluate snapshots at the current instant.
  useLocalCalendarDay();
  const result = analyzeNetPosition(bankSummaries, statements, new Date(), { allowUndatedBank: true });

  const recordExists = bankSummaries.length > 0;
  if (!result.hasBankData && !result.hasCCData && !recordExists) return null;
  const value = result.value;
  const hasValue = result.hasBankData && value !== undefined;
  const cardPrefixes = result.cardOutstanding.map(card => `${card.cardIssuer} ****${card.cardLastFour}:`);
  // Existing messages are attached to their matching row; no accounting rules are duplicated here.
  const bankWarnings = [...result.amountWarnings, ...result.dateWarnings].filter(message =>
    !cardPrefixes.some(prefix => message.startsWith(prefix)) && !message.startsWith('Incomplete') && !message.startsWith('Card debt'));
  if (result.bankStale) bankWarnings.push(`This recorded bank balance is over ${STALENESS_DAYS} days old; later bank activity is not reflected.`);
  const bankDate = result.bankReferenceDate ? format(result.bankReferenceDate, 'd MMM yyyy') : 'Date unavailable';
  const bankDateBasis = !result.bankReferenceDate ? 'Balance date unavailable' : result.bankDateBasis === 'closing_balance' ? 'Reported closing-balance date' :
    result.bankDateBasis === 'period_end' ? 'Statement period end' : 'Approximate balance date';
  const about = ['Recorded bank balance minus unpaid card debt.',
    'One bank balance used; other bank accounts are not included.',
    'This estimate uses recorded statement balances. Later purchases and payments are not included. Statements marked as paid contribute zero outstanding.',
    ...result.amountWarnings.filter(message => message.startsWith('Incomplete') || message.startsWith('Card debt'))];
  if (hasValue && value < 0) about.push('Included card debt exceeds the recorded bank balance.');
  const unavailableReason = !recordExists ? 'No bank statement — net cash position cannot be calculated.' :
    result.amountWarnings[0] ?? 'No usable recorded bank closing balance.';
  return (
    <TooltipProvider delayDuration={200}>
      <Card className="@container min-w-0">
      <CardHeader className="pb-0">
        <CardTitle className="flex min-w-0 items-center justify-between gap-2 text-sm font-medium text-muted-foreground">
          <span className="flex min-w-0 items-center gap-2">
            <Wallet className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            Estimated Net Position
          </span>
          <DetailTooltip label="About estimated net position" messages={about} />
        </CardTitle>
      </CardHeader>
      <CardContent>
        {result.hasBankData ? (
          <>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 pb-5">
              {hasValue ? <output aria-label="Estimated net position amount" className={`max-w-full break-all font-mono font-semibold tracking-tight tabular-nums text-[clamp(1rem,7cqw,1.875rem)] ${value < 0 ? 'text-destructive' : 'text-success'}`}>
                {formatCurrency(value, currency)}
              </output> : <p className="text-sm text-muted-foreground">{unavailableReason}</p>}
              {hasValue && result.incomplete && <span className="rounded-md border border-amber-500/30 px-2 py-0.5 text-sm text-amber-500">Partial</span>}
            </div>
            <Separator />
            <div role="group" aria-label="Recorded Bank Balance" className={`${balanceRow} py-2 text-sm`}>
              <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden text-muted-foreground">
                <Building2 className="size-4 shrink-0" aria-hidden="true" />
                <BankIdentity label={result.bankLabel} />
              </div>
              <span className="min-w-0 break-all text-right font-mono tabular-nums">{formatCurrency(result.bankBalance!, currency)}</span>
              <DetailTooltip label="Bank balance details" warning={bankWarnings.length > 0}
                messages={[`${bankDateBasis}: ${bankDate}.`, ...bankWarnings]} />
            </div>
            <Separator />
            <div className="pt-4">
              <div className={`${balanceRow} text-sm`}>
                <span className="flex min-w-0 items-center gap-2 text-muted-foreground"><CreditCard className="h-4 w-4 shrink-0" aria-hidden="true" />CC Outstanding</span>
                <span className="min-w-0 break-all text-right font-mono tabular-nums">{result.hasCCData && result.ccAmountCoverage.value !== null && result.ccUnpaidOutstanding !== null ? formatCurrency(-result.ccUnpaidOutstanding, currency) : 'Unavailable'}</span>
                <span aria-hidden="true" className="size-11" />
              </div>
              {!result.hasCCData && <p className="mt-2 text-sm text-muted-foreground">No card data</p>}
              <div className="mt-2 space-y-2">
                {result.cardOutstanding.map(card => {
                  const id = `${card.cardIssuer} ****${card.cardLastFour}`;
                  const messages = [...result.amountWarnings, ...result.dateWarnings].filter(message => message.startsWith(`${id}:`));
                  return <div key={card.identityKey ?? id} className={`${balanceRow} text-sm`}>
                    <div className="min-w-0 text-muted-foreground"><div className="break-words">{id}</div><div>{card.statementDate ? format(card.statementDate, 'd MMM yyyy') : 'Date unavailable'}</div></div>
                    <div className="min-w-0 text-right">{card.isPaid && <div className="text-sm text-muted-foreground">Paid</div>}
                      <div className="break-all font-mono tabular-nums">{card.outstanding === null ? 'Unavailable' : formatCurrency(card.outstanding, currency)}</div></div>
                    <DetailTooltip label={`${id} details`} warning={!card.isPaid && messages.length > 0} alignToAmount={card.isPaid}
                      messages={[card.dateLabel, ...messages, card.isPaid ? 'Marked paid; contributes zero to this estimate.' : 'Recorded statement amount. Later payments and purchases are not reflected.']} />
                  </div>;
                })}
              </div>
            </div>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">{unavailableReason}</p>
        )}
      </CardContent>
      </Card>
    </TooltipProvider>
  );
}
