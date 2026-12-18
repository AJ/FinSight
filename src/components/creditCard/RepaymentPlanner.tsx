"use client";

import { useId, useMemo, useState } from 'react';
import { format } from 'date-fns';
import { useLocalCalendarDay } from '@/lib/useLocalCalendarDay';
import { statementDateEvidence } from '@/lib/statements/statementDates';
import { Calculator } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { calculateRepaymentPlan, repaymentCardsFromStatements, type RepaymentPlan } from '@/lib/creditCard/repaymentPlanner';
import { formatCurrency } from '@/lib/currencyFormatter';
import { currencyDecimalPlaces } from '@/lib/currencyPrecision';
import { repaymentUnits } from '@/lib/creditCard/interestCalculator';
import type { Currency } from '@/types';
import type { PaymentStrategy, PayoffResult } from '@/types/creditCard';

export function RepaymentPlanner() {
  const currency = useSettingsStore(state => state.currency);
  // A different currency is a new hypothetical plan, not an implicit conversion.
  return <Planner key={currency.code} currency={currency} />;
}

function WholeAmountInput({ label, value, onChange, currency, optional, description, onInvalid }: {
  label: string; value: string; onChange: (value: string) => void; currency: Currency;
  optional?: boolean; description: string; onInvalid: (invalid: boolean) => void;
}) {
  const id = useId();
  const [error, setError] = useState<string | null>(null);
  const digits = currencyDecimalPlaces(currency.code);
  function change(text: string) {
    if (!/^\d*$/.test(text)) {
      setError('Enter whole currency units only, without punctuation.'); onInvalid(true); return;
    }
    if (text !== '' && !Number.isSafeInteger(Number(text) * 10 ** digits)) {
      setError('This amount exceeds the supported calculation range. Enter a smaller amount.'); onInvalid(true); return;
    }
    onChange(text);
    const message = !optional && text !== '' && Number(text) === 0 ? 'Enter a monthly budget greater than zero.' : null;
    setError(message); onInvalid(message !== null);
  }
  return <div className="space-y-2">
    <Label htmlFor={id} className="text-base font-semibold">{label}{optional && <span className="font-normal text-muted-foreground"> (optional)</span>}</Label>
    <div className="flex h-12 items-center rounded-md border border-input bg-transparent focus-within:ring-2 focus-within:ring-ring">
      <span aria-hidden="true" className="pl-3 text-muted-foreground">{currency.symbol}</span>
      <Input id={id} type="text" inputMode="numeric" pattern="[0-9]*" value={value}
        placeholder={optional ? '0' : 'Enter amount'} aria-invalid={error !== null} aria-describedby={`${id}-context${error ? ` ${id}-error` : ''}`}
        className="h-full min-w-0 border-0 bg-transparent font-mono text-lg shadow-none focus-visible:ring-0 dark:bg-transparent"
        onKeyDown={event => { if (!event.ctrlKey && !event.metaKey && event.key.length === 1 && !/^\d$/.test(event.key)) event.preventDefault(); }}
        onPaste={event => { event.preventDefault(); const pasted = event.clipboardData.getData('text');
          const start = event.currentTarget.selectionStart ?? value.length;
          const end = event.currentTarget.selectionEnd ?? start;
          if (!/^\d+$/.test(pasted)) { setError('Enter whole currency units only, without punctuation.'); onInvalid(true); return; }
          change(value.slice(0, start) + pasted + value.slice(end));
        }} onChange={event => change(event.target.value)} />
      {digits > 0 && <span aria-hidden="true" className="pr-3 font-mono text-lg text-muted-foreground">.{ '0'.repeat(digits) }</span>}
    </div>
    <p id={`${id}-context`} className="text-sm leading-relaxed text-muted-foreground">{description}</p>
    {error && <p id={`${id}-error`} role="alert" className="text-sm text-destructive">{error}</p>}
  </div>;
}

function Scenario({ title, context, result, date, currency, lumpSum }: {
  title: string; context?: string; result: PayoffResult; date: Date | null; currency: Currency; lumpSum?: number;
}) {
  const money = (amount: number) => formatCurrency(amount, currency);
  return <section aria-label={title} className="space-y-4">
    <div className="space-y-1"><h3 className="text-base font-semibold">{title}</h3>{context && <p className="text-sm text-muted-foreground">{context}</p>}</div>
    {result.status === 'paid_off' ? <>
      <div className="space-y-1"><p className="text-sm text-muted-foreground">Debt-free by</p>
        <p className="text-2xl font-semibold tracking-tight">{result.months === 0 ? 'Cleared by the lump sum' : date ? format(date, 'MMMM yyyy') : 'Date unavailable'}</p>
        <p className="text-sm text-muted-foreground">{result.months} monthly payment{result.months === 1 ? '' : 's'}{lumpSum ? ' after the lump-sum payment' : ''}.</p>
      </div>
      <dl className="grid gap-4 @min-[32rem]:grid-cols-2"><div><dt className="text-sm text-muted-foreground">Total interest</dt><dd className="mt-1 font-mono text-lg font-semibold">{money(result.totalInterest)}</dd></div>
        <div><dt className="text-sm text-muted-foreground">Total paid</dt><dd className="mt-1 font-mono text-lg font-semibold">{money(result.totalPaid)}</dd>
          {!!lumpSum && <p className="mt-1 text-sm text-muted-foreground">Includes the {money(lumpSum)} lump sum.</p>}</div></dl>
    </> : <p role="status" className="text-sm text-muted-foreground">{result.status === 'not_repaying'
      ? 'These payments do not reduce the remaining balances. A debt-free date and lifetime totals cannot be estimated.'
      : result.status === 'horizon_exceeded' ? 'Balances are not cleared within the 50-year calculation limit. A debt-free date and lifetime totals are unavailable.'
      : 'A complete estimate is unavailable because the recorded amounts or rates exceed the supported calculation range.'}</p>}
  </section>;
}

function EstimateExplanation() {
  return <details className="group border-t border-border pt-4">
    <summary className="min-h-11 cursor-pointer py-2 font-medium text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">How this estimate works</summary>
    <div className="w-full space-y-3 pt-2 text-sm leading-relaxed text-muted-foreground">
      <p>The planner first reduces your recorded card balances by any lump-sum payment you enter. Avalanche targets the highest interest rate first, while Snowball targets the smallest balance first. If a card is cleared, any remaining lump sum moves to the next card. The lump sum is separate from your monthly budget.</p>
      <p>Monthly payments begin one calendar month later. Each month, the planner adds interest, covers every card’s recorded minimum and distributes the remaining budget according to your strategy. Your total monthly budget stays the same as cards clear, so their payments become available for the remaining cards. A payment is capped at the amount owed.</p>
      <p>The comparison assumes no lump sum and repeats each card’s current recorded minimum separately. Those individual payments stop when each card clears; they are not redirected to other cards. Total paid includes principal and estimated interest, with any lump sum counted once as part of repaying the principal.</p>
      <p>No new purchases or fees are added, and APR stays unchanged. Your bank may change its minimum-payment requirements, which this model cannot predict. A partial lump sum does not proportionally reduce a recorded minimum; a simulated monthly payment is capped at the remaining debt including that month’s interest. Clearing a balance in this simulation does not establish that your bank considers a current statement’s minimum paid.</p>
      <p>APRs come from the latest recorded statements where available. Otherwise the planner uses an issuer estimate, or a general fallback, labelled “assumed” in the breakdown. These are not live bank rates. Interest is rounded to the currency’s minor unit each month; calculations retain that precision even though your entered budgets are whole units. A final settlement can include a fractional unit, including a residual below one unit; your bank’s settlement rules may differ.</p>
      <p>The estimate starts today and updates when the date changes. The first monthly payment falls one month later. These are hypothetical estimates, not bank repayment schedules. Changing this plan does not make payments, update saved balances or mark statements as paid.</p>
    </div>
  </details>;
}

function PlanResults({ plan, currency, minimum, lumpSum, inputInvalid }: { plan: RepaymentPlan | null; currency: Currency; minimum: number | null; lumpSum: number; inputInvalid: boolean }) {
  const money = (amount: number | null) => formatCurrency(amount, currency);
  if (plan?.status === 'unsupported_precision') return <p role="status" className="text-sm text-muted-foreground">Repayment estimate unavailable. A saved balance or minimum payment has more decimal places than {currency.code} allows. Check the amounts on your card statements.</p>;
  if (!plan) return <p role="status" className="text-sm text-muted-foreground">{inputInvalid ? 'Your repayment estimate will appear here once the highlighted input is corrected.' : 'Enter a monthly budget to see your repayment estimate.'}</p>;
  if (plan.status === 'identity_unavailable') return <p role="status" className="text-sm text-muted-foreground">Repayment estimate unavailable — some saved statements have invalid card identification, so their balances cannot be grouped reliably. Individual statement balances remain visible in Your Cards.</p>;
  if (plan.status === 'missing_inputs') return <div role="status" className="space-y-2 text-sm"><p>A complete plan needs every card’s recorded balance and minimum payment.</p>{plan.missingCards.map(card => <p key={card} className="text-muted-foreground">{card}: balance or minimum unavailable.</p>)}</div>;
  if (plan.status === 'invalid_input') return <p role="status" className="text-sm text-muted-foreground">The recorded card balances, minimum payments or APRs cannot be used for this estimate. Review the statement details.</p>;
  if (plan.status === 'insufficient_funds') return <div role="status" className="space-y-2 text-sm"><h3 className="text-base font-semibold">Monthly budget is below the required minimums</h3><p>Minimums total {money(plan.minimumTotal)} for the first simulated month. Your budget has a shortfall of {money(plan.shortfall)}.</p><p className="text-muted-foreground">Increase the monthly budget to estimate a plan that covers every card’s minimum. No repayment forecast or allocation is proposed.</p></div>;
  return <div className="space-y-6">
    <Scenario title="Your estimated result" result={plan.result} date={plan.payoffDate} currency={currency} lumpSum={lumpSum - plan.unusedLumpSum} />
    <div className="border-t border-border pt-6"><Scenario title="Repeating today’s recorded minimums" context={`${money(minimum)}/month initially, with no lump-sum payment.`} result={plan.baseline} date={plan.baselineDate} currency={currency} /></div>
    <div className="flex flex-wrap gap-x-8 gap-y-2 border-t border-border pt-4 text-sm" aria-label="Plan comparison">
      {plan.interestSaved !== null && plan.monthsSaved !== null ? <>
        <p><strong className="font-mono">{money(Math.abs(plan.interestSaved))}</strong> {plan.interestSaved < 0 ? 'more interest' : 'less interest'}</p>
        <p><strong>{Math.abs(plan.monthsSaved)} months</strong> {plan.monthsSaved < 0 ? 'later' : 'sooner'}</p>
      </> : <p className="text-muted-foreground">Interest savings and time comparison require both scenarios to complete.</p>}
    </div>
    {plan.unusedLumpSum > 0 && <p className="text-sm text-muted-foreground">Unused lump sum: {money(plan.unusedLumpSum)}. It is not counted in total paid.</p>}
    {plan.firstMonthUnused > 0 && plan.result.status === 'paid_off' && <p className="text-sm text-muted-foreground">Unused first-month budget: {money(plan.firstMonthUnused)}. Payments are capped at the debt owed.</p>}
  </div>;
}

function Planner({ currency }: { currency: Currency }) {
  const statements = useCreditCardStore(state => state.statements);
  const today = useLocalCalendarDay();
  const { cards, hasExcludedStatements, anchor } = useMemo(() => {
    const now = new Date();
    const cards = repaymentCardsFromStatements(statements, now);
    const hasExcludedStatements = !cards.length && statements.some(statement => {
      const date = statementDateEvidence(statement).date;
      return date && date > now;
    });
    return { cards, hasExcludedStatements, anchor: today ?? now };
  }, [statements, today]);
  const [monthly, setMonthly] = useState('');
  const [lump, setLump] = useState('');
  const [monthlyInvalid, setMonthlyInvalid] = useState(false);
  const [lumpInvalid, setLumpInvalid] = useState(false);
  const [strategy, setStrategy] = useState<PaymentStrategy>('avalanche');
  const strategyId = useId();
  const decimals = currencyDecimalPlaces(currency.code);
  const identityUnavailable = cards.some(card => card.identityUnavailable);
  const plan = useMemo(() => identityUnavailable ? calculateRepaymentPlan(cards, 1, 0, strategy, decimals, anchor)
    : monthly === '' || monthlyInvalid || lumpInvalid ? null
    : calculateRepaymentPlan(cards, Number(monthly), Number(lump || 0), strategy, decimals, anchor),
  [cards, monthly, lump, strategy, decimals, anchor, monthlyInvalid, lumpInvalid, identityUnavailable]);
  const money = (amount: number | null) => formatCurrency(amount, currency);
  // The totals are visible before a budget is entered. Don't display a rounded
  // amount that the subsequent estimate cannot use.
  function recordedTotal(field: 'balance' | 'minimumDue') {
    if (identityUnavailable) return null;
    let totalUnits = 0;
    for (const card of cards) {
      const amount = card[field];
      if (amount === null) return null;
      const units = repaymentUnits(amount, decimals);
      if (typeof units !== 'number') return null;
      totalUnits += units;
    }
    return Number.isSafeInteger(totalUnits) ? totalUnits / 10 ** decimals : null;
  }
  const total = recordedTotal('balance');
  const minimum = recordedTotal('minimumDue');
  return <Card className="@container gap-4">
    <CardHeader className="gap-3"><CardTitle className="flex items-center gap-2 text-base"><Calculator aria-hidden="true" className="size-4 text-primary" />Repayment Planner</CardTitle>
      <p className="text-sm leading-relaxed text-muted-foreground">Choose a monthly budget to see when your cards could be cleared. An optional lump sum reduces the balance before monthly payments begin.</p>
    </CardHeader>
    <CardContent className="space-y-6">
      {cards.length === 0 ? <p role="status" className="text-sm text-muted-foreground">
        {hasExcludedStatements ? 'No current balance to plan for. Future-dated statements are excluded.'
          : 'All recorded card balances are paid or zero. No repayment plan is needed.'}
      </p> : <>
        <div className="flex flex-wrap gap-x-8 gap-y-2 border-y border-border py-3 text-sm text-muted-foreground"><p>{cards.length} card{cards.length === 1 ? '' : 's'}</p><p>Recorded balance <strong className="font-mono text-foreground">{money(total)}</strong></p><p>Recorded minimums <strong className="font-mono text-foreground">{money(minimum)}/month</strong></p><p>Estimate starts {format(anchor, 'd MMM yyyy')}</p></div>
        <div className="grid gap-6 @min-[64rem]:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
          <section aria-label="Set your payments" className="min-w-0 space-y-6 @min-[64rem]:border-r @min-[64rem]:border-border @min-[64rem]:pr-8">
            <WholeAmountInput label="Monthly payment budget" value={monthly} onChange={setMonthly} currency={currency} onInvalid={setMonthlyInvalid} description="Total across all cards, including minimums. Repeated every month, starting one month from today." />
            <WholeAmountInput label="Lump-sum payment" optional value={lump} onChange={setLump} currency={currency} onInvalid={setLumpInvalid} description="Paid once now, separately from your monthly budget. Leave empty for none." />
            <div className="space-y-2"><Label id={strategyId} className="text-base font-semibold">Payment strategy</Label>
              <RadioGroup aria-labelledby={strategyId} aria-describedby={`${strategyId}-description`} value={strategy} onValueChange={value => { if (value === 'avalanche' || value === 'snowball') setStrategy(value); }} className="flex flex-wrap gap-x-6 gap-y-2">
                {(['avalanche', 'snowball'] as const).map(value => <div key={value} className="flex min-h-11 items-center gap-2"><RadioGroupItem id={`${strategyId}-${value}`} value={value} /><Label htmlFor={`${strategyId}-${value}`} className="flex min-h-11 cursor-pointer items-center">{value === 'avalanche' ? 'Avalanche' : 'Snowball'}</Label></div>)}
              </RadioGroup>
              <p id={`${strategyId}-description`} className="text-sm leading-relaxed text-muted-foreground">After minimums, {strategy === 'avalanche' ? 'extra monthly money targets the highest interest rate first.' : 'extra monthly money targets the smallest remaining balance first.'} The lump sum follows the same priority without reserving minimums.</p>
              {cards.length === 1 && <p className="text-sm text-muted-foreground">With one card, both strategies give the same result.</p>}
            </div>
          </section>
          <section aria-label="Repayment results" className={`min-w-0${!plan || plan.status === 'insufficient_funds' ? ' flex min-h-32 items-center justify-center text-center' : ''}`}><PlanResults plan={plan} currency={currency} minimum={minimum} lumpSum={Number(lump || 0)} inputInvalid={monthlyInvalid || lumpInvalid} /></section>
        </div>
        {plan?.status === 'ready' && plan.result.status !== 'invalid_input' && <details className="border-t border-border pt-4">
          <summary className="min-h-11 cursor-pointer py-2 font-semibold text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">Payment breakdown · {cards.length} card{cards.length === 1 ? '' : 's'}</summary>
          <p className="py-3 text-sm text-muted-foreground">The lump sum is paid once now. The first monthly allocation includes minimums and can change as cards clear. Your total monthly budget stays constant.</p>
          <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="border-b border-border text-left text-muted-foreground">{['Card', 'Recorded balance', 'APR', 'Lump sum now', 'First monthly allocation'].map((label, index) => <th key={label} scope="col" className={`px-3 py-3 font-medium ${index > 0 ? 'text-right' : ''}`}>{label}</th>)}</tr></thead>
            <tbody>{plan.allocations.map(card => <tr key={card.identityKey ?? `${card.issuer}-${card.lastFour}`} className="border-b border-border"><th scope="row" className="px-3 py-3 text-left font-medium">{card.issuer} ****{card.lastFour}</th><td className="px-3 py-3 text-right font-mono">{money(card.balance)}</td><td className="px-3 py-3 text-right">{(card.apr * 100).toFixed(1)}%{card.aprAssumed ? ' (assumed)' : ''}</td><td className="px-3 py-3 text-right font-mono">{money(card.lumpSum)}</td><td className="px-3 py-3 text-right font-mono">{money(card.firstMonthly)}</td></tr>)}</tbody>
          </table></div>
        </details>}
      </>}
      <EstimateExplanation />
      <p className="text-sm text-muted-foreground">Changing this plan does not make payments or update statement payment status.</p>
    </CardContent>
  </Card>;
}
