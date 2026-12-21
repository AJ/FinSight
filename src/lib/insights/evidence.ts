import { addMonths, endOfDay, endOfMonth, format, startOfMonth, subMonths } from 'date-fns';
import { SourceType, type BudgetPeriod, type Transaction } from '@/types';
import { rolesOf, spendingContributionOf } from '@/lib/analytics';
import { BudgetHistoryError, exclusionText, monthlyActivity } from '@/lib/budget/historyMoney';
import { budgetAmount, BudgetAmountError, budgetUnits } from '@/lib/budget/allocationMoney';
import { buildMerchantKey } from '@/lib/categorization/merchantRules';
import { CARD_SPENDING_PERIOD_MONTHS, computePeriodRanges } from '@/components/creditCard/periodComparison';
import { getCurrencyByCode } from '@/lib/parsers/currencyDetector';
import { createCurrencyDecimalFormatter } from '@/lib/currencyPrecision';
import { monetaryRows, transactionMoney, resolvedMoneyCurrency, moneyIssue, SPENDING_ROLES } from '@/lib/analytics/monetaryPresentation';
import type { Currency } from '@/types';

export type InsightScope = 'all' | 'credit_card';
export type EvidenceFamily = 'category' | 'period' | 'merchant' | 'purchase' | 'budget';

export interface EvidenceDisplay {
  measures: Array<{ label: string; value: number; unit: 'currency' | 'percent' | 'count' }>;
  context?: string;
}

export interface EvidenceFinding {
  id: string;
  family: EvidenceFamily;
  scope: InsightScope | 'overall_budget';
  start: string;
  end: string;
  label: string;
  facts: string[];
  category?: string;
  display?: EvidenceDisplay;
}

export interface InsightEvidence {
  monetaryIssue?: string;
  budgetNotice?: string;
  comparisonNotice?: string;
  version: 1;
  scope: InsightScope;
  currencyCode: string;
  start: string;
  end: string;
  observedRows: number;
  findings: EvidenceFinding[];
  identity: string;
}

interface DateWindow { start: Date; end: Date }
interface SpendTotals {
  gross: bigint;
  refunds: bigint;
  cashback: bigint;
  net: bigint;
  contributingRows: number;
  observedRows: number;
  observedStart?: string;
  observedEnd?: string;
  categories: Map<string, bigint>;
}

const day = (date: Date) => format(date, 'yyyy-MM-dd');
const month = (date: Date) => format(date, 'yyyy-MM');
// Keep the same integer amounts for the model and Explore. Convert only at the
// display boundary, after refunds, cashback and category changes are applied.
const zero = BigInt(0);
const magnitude = (value: bigint) => value < zero ? -value : value;
const percent = (part: bigint, total: bigint) => 100 * Number(part) / Number(total);

function evidenceMoney(currency: Currency) {
  const formatter = createCurrencyDecimalFormatter(currency.code);
  const amount = (units: bigint) => budgetAmount(Number(units), currency);
  const formatUnits = (units: bigint) => formatter(amount(units));
  return Object.assign(formatUnits, {
    amount,
    units: (value: number) => BigInt(budgetUnits(value, currency)),
  });
}
type MoneyFormatter = ReturnType<typeof evidenceMoney>;
const validDate = (value: Date) => value instanceof Date && Number.isFinite(value.getTime());
const inWindow = (date: Date, window: DateWindow) => date >= window.start && date <= window.end;

function sourceRows(rows: Transaction[], scope: InsightScope): Transaction[] {
  return rows.filter(row => validDate(row.date) &&
    (scope === 'all' || row.sourceType === SourceType.CreditCard));
}

function windowTotals(rows: Transaction[], window: DateWindow, money: MoneyFormatter): SpendTotals {
  const totals: SpendTotals = {
    gross: zero, refunds: zero, cashback: zero, net: zero, contributingRows: 0,
    observedRows: 0, categories: new Map(),
  };
  for (const row of rows) {
    if (!inWindow(row.date, window)) continue;
    const date = day(row.date);
    totals.observedRows++;
    if (!totals.observedStart || date < totals.observedStart) totals.observedStart = date;
    if (!totals.observedEnd || date > totals.observedEnd) totals.observedEnd = date;
    const contribution = spendingContributionOf(row);
    const grossSpend = money.units(contribution.grossSpend);
    const spendRefunds = money.units(contribution.spendRefunds);
    const cardCashback = money.units(contribution.cardCashback);
    totals.gross += grossSpend;
    totals.refunds += spendRefunds;
    totals.cashback += cardCashback;
    if (grossSpend || spendRefunds || cardCashback) totals.contributingRows++;
    if (grossSpend || spendRefunds) {
      const category = row.category?.id ?? 'uncategorized';
      totals.categories.set(category,
        (totals.categories.get(category) ?? zero) + grossSpend - spendRefunds);
    }
  }
  totals.net = totals.gross - totals.refunds - totals.cashback;
  return totals;
}

export function isValidCardInsightPeriod(endingMonth: Date, months: number, today: Date): boolean {
  return validDate(endingMonth) && CARD_SPENDING_PERIOD_MONTHS.includes(months)
    && startOfMonth(endingMonth) <= startOfMonth(today);
}

function cardWindows(endingMonth: Date, months: number, today: Date): { main: DateWindow; comparison: DateWindow } {
  if (!isValidCardInsightPeriod(endingMonth, months, today)) {
    throw new Error('Choose a valid past or current card spending period.');
  }
  const ranges = computePeriodRanges(months, endingMonth);
  if (month(endingMonth) !== month(today)) {
    return { main: ranges.current, comparison: ranges.previous };
  }
  return {
    main: { ...ranges.current, end: endOfDay(today) },
    comparison: { ...ranges.previous, end: endOfDay(subMonths(today, months)) },
  };
}

function dashboardWindows(rows: Transaction[], today: Date): { main: DateWindow; comparison: DateWindow } {
  let earliest = rows[0].date.getTime();
  let latest = earliest;
  for (const row of rows) {
    earliest = Math.min(earliest, row.date.getTime());
    latest = Math.max(latest, row.date.getTime());
  }
  const first = new Date(earliest);
  const last = new Date(latest);
  const latestMonth = startOfMonth(last);
  const previousMonth = subMonths(latestMonth, 1);
  return {
    main: { start: first, end: last },
    comparison: {
      start: previousMonth,
      end: month(last) === month(today)
        ? endOfDay(subMonths(today, 1)) : endOfMonth(previousMonth),
    },
  };
}

function rangeFinding(id: string, family: EvidenceFamily, scope: InsightScope | 'overall_budget',
  window: DateWindow, label: string, facts: string[], display: EvidenceDisplay,
  category?: string): EvidenceFinding {
  return { id, family, scope, start: day(window.start), end: day(window.end), label, facts, category, display };
}

function categoryFindings(main: SpendTotals, window: DateWindow, scope: InsightScope,
  rows: Transaction[], baseCurrency: Currency, spendingCurrencyCode: string, money: MoneyFormatter): EvidenceFinding[] {
  const baseMoney = spendingCurrencyCode === baseCurrency.code ? money : evidenceMoney(baseCurrency);
  const receipt = (role: 'income' | 'borrowingReceived' | 'bankCashback') => {
    const contributors = monetaryRows(rows, [role]);
    const readiness = transactionMoney(contributors, baseCurrency);
    if (readiness.status === 'blocked') return `Unavailable: ${moneyIssue(readiness)}`;
    if (readiness.status === 'ready' && readiness.currency.code !== spendingCurrencyCode) {
      return `Unavailable in ${spendingCurrencyCode}: recorded receipts are in ${readiness.currency.code}. No conversion applied.`;
    }
    const code = resolvedMoneyCurrency(readiness, baseCurrency).code;
    const formatReceipt = code === spendingCurrencyCode ? money : baseMoney;
    return `${formatReceipt(contributors.reduce((sum, row) => sum + formatReceipt.units(Math.abs(row.amount)), zero))} ${code}`;
  };
  const positives = [...main.categories.entries()].filter(([, value]) => value > 0)
    .sort((a, b) => Number(b[1] - a[1]) || a[0].localeCompare(b[0]));
  const denominator = positives.reduce((sum, [, value]) => sum + value, zero);
  const findings = [rangeFinding('spending-total', 'category', scope, window, 'Recorded net spending', [
    `Gross spending: ${money(main.gross)}`,
    `Category refunds: ${money(main.refunds)}`,
    `Card cashback deduction: ${money(main.cashback)}`,
    `Net spending: ${money(main.net)}`,
    `Contributing rows: ${main.contributingRows}`,
    `Observed rows: ${main.observedRows}`,
    ...(scope === 'all' ? [`Identified earnings: ${receipt('income')}`,
    `Borrowing received: ${receipt('borrowingReceived')}`,
    `Bank cashback received: ${receipt('bankCashback')}`]
      : ['Bank income and bank receipts are outside this card-only scope.']),
  ], {
    measures: [
      { label: 'Gross spending', value: money.amount(main.gross), unit: 'currency' },
      { label: 'Refunds', value: money.amount(main.refunds), unit: 'currency' },
      { label: 'Card cashback', value: money.amount(main.cashback), unit: 'currency' },
      { label: 'Net spending', value: money.amount(main.net), unit: 'currency' },
    ],
    context: `${main.contributingRows} spending contributions. Net = gross − refunds − card cashback.`,
  })];
  for (const [category, value] of positives.slice(0, 5)) {
    findings.push(rangeFinding(`category-${category}`, 'category', scope, window,
      `${category} spending`, [
        `Net category spending after assigned refunds: ${money(value)}`,
        `Share of all positive category totals: ${(percent(value, denominator)).toFixed(1)}%`,
        `All-positive-category denominator: ${money(denominator)}`,
      ], {
        measures: [
          { label: 'Category spending', value: money.amount(value), unit: 'currency' },
          { label: 'Positive category total', value: money.amount(denominator), unit: 'currency' },
          { label: 'Share', value: percent(value, denominator), unit: 'percent' },
        ],
        context: 'Category spending is after assigned refunds; cashback is not allocated to categories.',
      }, category));
  }
  const dining = main.categories.get('dining') ?? zero;
  const groceries = main.categories.get('groceries') ?? zero;
  const food = dining + groceries;
  if (dining || groceries) {
    const positive = (dining > zero ? dining : zero) + (groceries > zero ? groceries : zero);
    const share = food > zero ? percent(positive, denominator) : null;
    findings.push(rangeFinding('category-food', 'category', scope, window,
      'Dining and groceries combined', [
        `Combined net category spending: ${money(food)}`,
        ...(share === null ? [] : [
          `Positive dining and grocery totals: ${money(positive)} of ${money(denominator)} across all positive categories (${share.toFixed(1)}%)`,
        ]),
      ], {
        measures: [
          { label: 'Dining + groceries after refunds', value: money.amount(food), unit: 'currency' },
          ...(share === null ? [] : [
            { label: 'Positive dining and grocery totals', value: money.amount(positive), unit: 'currency' as const },
            { label: 'All positive categories', value: money.amount(denominator), unit: 'currency' as const },
            { label: 'Share of positive categories', value: share, unit: 'percent' as const },
          ]),
        ],
        context: 'Net spending includes refunds. Only categories with positive totals contribute to a spending share.',
      }));
  }
  return findings;
}

function comparisonFinding(rows: Transaction[], mainWindow: DateWindow,
  previousWindow: DateWindow, scope: InsightScope, today: Date, money: MoneyFormatter): EvidenceFinding | null {
  const comparisonMain = scope === 'all'
    ? { start: startOfMonth(mainWindow.end),
        end: month(mainWindow.end) === month(today) ? endOfDay(today) : endOfMonth(mainWindow.end) }
    : mainWindow;
  const current = windowTotals(rows, comparisonMain, money);
  const previous = windowTotals(rows, previousWindow, money);
  if (!current.contributingRows || !previous.contributingRows) return null;
  const delta = current.net - previous.net;
  const categories = new Set([...current.categories.keys(), ...previous.categories.keys()]);
  const categoryDeltas = [...categories].map(category => [category,
    (current.categories.get(category) ?? zero) - (previous.categories.get(category) ?? zero)] as const)
    .sort((a, b) => Number(magnitude(b[1]) - magnitude(a[1])) || a[0].localeCompare(b[0]));
  return rangeFinding('period-change', 'period', scope, comparisonMain,
    'Recorded spending comparison', [
      `Previous window: ${day(previousWindow.start)} to ${day(previousWindow.end)}`,
      `Previous observed dates: ${previous.observedStart} to ${previous.observedEnd}; contributing rows: ${previous.contributingRows}`,
      `Previous gross/refunds/cashback/net: ${money(previous.gross)} / ${money(previous.refunds)} / ${money(previous.cashback)} / ${money(previous.net)}`,
      `Current observed dates: ${current.observedStart} to ${current.observedEnd}; contributing rows: ${current.contributingRows}`,
      `Current gross/refunds/cashback/net: ${money(current.gross)} / ${money(current.refunds)} / ${money(current.cashback)} / ${money(current.net)}`,
      `Net change: ${money(delta)}`,
      previous.net === zero ? (current.net > 0 ? 'New spending; percentage unavailable from zero baseline' : 'Percentage unavailable from zero baseline')
        : `Percent change using absolute previous net: ${(percent(delta, magnitude(previous.net))).toFixed(1)}%`,
      `Category changes: ${categoryDeltas.map(([category, value]) => `${category} ${money(value)}`).join('; ') || 'none'}`,
      `Cashback change: ${money(current.cashback - previous.cashback)} (deduct from category changes to reconcile)`,
    ], {
      measures: [
        { label: 'Previous net', value: money.amount(previous.net), unit: 'currency' },
        { label: 'Current net', value: money.amount(current.net), unit: 'currency' },
        { label: 'Change', value: money.amount(delta), unit: 'currency' },
        ...(previous.net === zero ? [] : [{ label: 'Change', value: percent(delta, magnitude(previous.net)),
          unit: 'percent' as const }]),
        ...categoryDeltas.slice(0, 2).map(([category, value]) => ({
          label: `${category} change`, value: money.amount(value), unit: 'currency' as const,
        })),
      ],
      context: `Previous: ${day(previousWindow.start)}–${day(previousWindow.end)} (${previous.contributingRows} contributing rows). Current: ${day(comparisonMain.start)}–${day(comparisonMain.end)} (${current.contributingRows} contributing rows). Recorded activity may not cover either whole window.`,
    });
}

function merchantFindings(rows: Transaction[], window: DateWindow, scope: InsightScope, money: MoneyFormatter): EvidenceFinding[] {
  const groups = new Map<string, { name: string; gross: bigint; refunds: bigint; purchases: Transaction[] }>();
  for (const row of rows) {
    if (!inWindow(row.date, window)) continue;
    const role = rolesOf(row);
    if ((row.transactionSubType !== 'purchase' || !role.includes('spend')) && !role.includes('spendOffset')) continue;
    const name = row.merchant?.trim() || row.description.trim();
    if (!name) continue;
    const key = buildMerchantKey(name);
    const group = groups.get(key) ?? { name, gross: zero, refunds: zero, purchases: [] };
    const value = spendingContributionOf(row);
    group.gross += money.units(value.grossSpend);
    group.refunds += money.units(value.spendRefunds);
    if (row.transactionSubType === 'purchase' && role.includes('spend')) group.purchases.push(row);
    groups.set(key, group);
  }
  return [...groups.entries()].filter(([, group]) => group.gross > 0)
    .sort((a, b) => Number(b[1].gross - a[1].gross) || a[0].localeCompare(b[0]))
    .slice(0, 5).map(([key, group], index) => {
      const examples = group.purchases.slice().sort((a, b) =>
        Math.abs(b.amount) - Math.abs(a.amount) || a.date.getTime() - b.date.getTime() || a.id.localeCompare(b.id)).slice(0, 3);
      return rangeFinding(`merchant-${index + 1}`, 'merchant', scope, window, group.name, [
        `Gross purchases: ${money(group.gross)} across ${group.purchases.length} purchase rows`,
        `Assigned refunds: ${money(group.refunds)}; net: ${money(group.gross - group.refunds)}`,
        `Largest sampled purchases: ${examples.map(row => `${day(row.date)} ${money(money.units(Math.abs(row.amount)))}`).join('; ')}`,
        `Sampled ${examples.length} of ${group.purchases.length} purchases; merchant key: ${key}`,
      ], {
        measures: [
          { label: 'Gross purchases', value: money.amount(group.gross), unit: 'currency' },
          { label: 'Assigned refunds', value: money.amount(group.refunds), unit: 'currency' },
          { label: 'Net', value: money.amount(group.gross - group.refunds), unit: 'currency' },
          { label: 'Purchases', value: group.purchases.length, unit: 'count' },
          ...(examples.length ? [{ label: 'Largest recorded purchase', value: Math.abs(examples[0].amount),
            unit: 'currency' as const }] : []),
        ],
        context: examples.length ? `Largest purchase shown was recorded on ${day(examples[0].date)}. Purchases are distinct from assigned refunds.`
          : 'Purchase totals do not include assigned refunds.',
      });
    });
}

function purchaseFindings(rows: Transaction[], window: DateWindow, scope: InsightScope, money: MoneyFormatter): EvidenceFinding[] {
  const purchases = rows.filter(row => inWindow(row.date, window) &&
    row.transactionSubType === 'purchase' && rolesOf(row).includes('spend'));
  return purchases.sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount) ||
    buildMerchantKey(a.merchant?.trim() || a.description).localeCompare(
      buildMerchantKey(b.merchant?.trim() || b.description)) ||
    a.date.getTime() - b.date.getTime() || a.id.localeCompare(b.id))
    .slice(0, 3).map((row, index) => rangeFinding(`purchase-${index + 1}`, 'purchase', scope,
      { start: row.date, end: row.date }, `Individual recorded purchase ${index + 1}`, [
        `Purchase amount: ${money(money.units(Math.abs(row.amount)))}`,
        `Saved merchant or description: ${row.merchant?.trim() || row.description}`,
        'This is one purchase, not a merchant total or evidence of a recurring schedule.',
      ], {
        measures: [{ label: 'Purchase amount', value: Math.abs(row.amount), unit: 'currency' }],
        context: `${row.merchant?.trim() || row.description} · ${day(row.date)}. One recorded purchase, not a recurring pattern.`,
      }));
}

function budgetFindings(history: ReturnType<typeof monthlyActivity>, main: DateWindow, scope: InsightScope,
  periods: Record<string, BudgetPeriod>, money: MoneyFormatter): EvidenceFinding[] {
  type BudgetMonth = { key: string; total: bigint | null; spent: bigint; card: bigint;
    byCategory: Map<string, bigint>; allocations: Map<string, bigint> };
  const months: BudgetMonth[] = [];
  const missing: string[] = [];
  for (let date = startOfMonth(main.start); date <= main.end; date = addMonths(date, 1)) {
    const key = month(date);
    const saved = periods[key];
    if (!saved) { missing.push(key); continue; }
    const byCategory = new Map<string, bigint>();
    for (const [category, series] of history.categories) {
      const amount = series.get(key);
      if (amount !== undefined) byCategory.set(category, amount);
    }
    months.push({
      key, byCategory,
      spent: history.totals.get(key) ?? zero,
      card: history.cardTotals.get(key) ?? zero,
      total: saved.income !== null && Number.isFinite(saved.income) && saved.income >= 0
        ? money.units(saved.income) : null,
      allocations: new Map(saved.allocations.filter(a => Number.isFinite(a.amount) && a.amount >= 0)
        .map(a => [a.categoryId, money.units(a.amount)])),
    });
  }
  if (!months.length) return [];
  const findings: EvidenceFinding[] = [];
  const withTotal = months.filter((entry): entry is BudgetMonth & { total: bigint } => entry.total !== null);
  const isShort = months.length <= 6;
  const examplesFor = <T extends { key: string }>(entries: T[], excess: (entry: T) => bigint) => isShort
    ? entries : [...new Map([...entries.slice(-3), ...entries.filter(entry => excess(entry) > 0)
      .sort((a, b) => Number(excess(b) - excess(a)) || a.key.localeCompare(b.key)).slice(0, 3)]
      .map(entry => [entry.key, entry])).values()];
  if (withTotal.length) {
    const budget = withTotal.reduce((sum, entry) => sum + entry.total, zero);
    const spent = withTotal.reduce((sum, entry) => sum + entry.spent, zero);
    const card = withTotal.reduce((sum, entry) => sum + entry.card, zero);
    const notAllocatedFromTotal = withTotal.reduce((sum, entry) => sum + entry.total -
      [...entry.allocations.values()].reduce((allocated, value) => allocated + value, zero), zero);
    const spendWithoutAllocation = withTotal.reduce((sum, entry) => sum +
      [...entry.byCategory].filter(([category]) => !entry.allocations.has(category))
        .reduce((unallocated, [, value]) => unallocated + value, zero), zero);
    const examples = examplesFor(withTotal, entry => entry.spent - entry.total);
    findings.push(rangeFinding('budget-overall', 'budget', 'overall_budget', main,
      'Saved overall budget versus recorded budget activity', [
        `Matching saved-total months: ${withTotal.length}; saved months with unavailable total: ${months.length - withTotal.length}; months without saved budgets: ${missing.length}`,
        ...(scope === 'credit_card' ? [`Selected month status: ${[...months.map(entry =>
          `${entry.key} ${entry.total === null ? 'saved, total unavailable' : 'saved with total'}`),
        ...missing.map(key => `${key} no saved budget`)].sort().join('; ')}`] : [
          `Matching saved-total date range: ${withTotal[0].key} to ${withTotal[withTotal.length - 1].key}`]),
        `Matching saved monthly totals: ${money(budget)}`,
        `Budget activity in matching dates: ${money(spent)}`,
        `Card spending within that activity: ${money(card)}`,
        `Overall remaining: ${money(budget - spent)}`,
        `Budget total not distributed to category allocations: ${money(notAllocatedFromTotal)}`,
        `Recorded budget activity in categories without an allocation: ${money(spendWithoutAllocation)}`,
        `Monthly examples (${isShort ? 'every matching month' : 'bounded recent and largest overruns'}): ${examples.map(entry => `${entry.key} total ${money(entry.total)}, activity ${money(entry.spent)}, card ${money(entry.card)}, remaining ${money(entry.total - entry.spent)}`).join('; ')}`,
        'Budget activity includes qualifying bank investments in the Investment category and excludes general card cashback. Monthly budgets are not prorated; early underspend is not an on-track forecast.',
      ], {
        measures: [
          { label: 'Saved budget', value: money.amount(budget), unit: 'currency' },
          { label: 'Budget activity used', value: money.amount(spent), unit: 'currency' },
          { label: 'Remaining', value: money.amount(budget - spent), unit: 'currency' },
          ...(scope === 'credit_card' ? [{ label: 'Card contribution', value: money.amount(card),
            unit: 'currency' as const }] : []),
          { label: 'Budgeted months', value: withTotal.length, unit: 'count' },
        ],
        context: `Overall budget across bank and card activity, including qualifying investments. ${missing.length} month(s) have no saved budget; ${months.length - withTotal.length} saved month(s) have no total. Activity excludes card cashback.`,
      }));
  }
  const categories = [...new Set(months.flatMap(entry => [...entry.allocations.keys()]))].sort();
  const categoryCandidates = categories.map(category => {
    const matched = months.filter(entry => entry.allocations.has(category));
    const allocation = matched.reduce((sum, entry) => sum + entry.allocations.get(category)!, zero);
    const spent = matched.reduce((sum, entry) => sum + (entry.byCategory.get(category) ?? zero), zero);
    const greatestOverrun = matched.reduce((largest, entry) => {
      const excess = (entry.byCategory.get(category) ?? zero) - entry.allocations.get(category)!;
      return excess > largest ? excess : largest;
    }, zero);
    return { category, matched, allocation, spent, greatestOverrun };
  }).sort((a, b) => Number(b.greatestOverrun - a.greatestOverrun) || Number(b.spent - a.spent) ||
    a.category.localeCompare(b.category));
  for (const candidate of categoryCandidates) {
    const { category, matched, allocation, spent } = candidate;
    const examples = examplesFor(matched, entry => (entry.byCategory.get(category) ?? zero) - entry.allocations.get(category)!);
    findings.push(rangeFinding(`budget-category-${category}`, 'budget', 'overall_budget', main,
      `Saved ${category} allocation versus recorded budget activity`, [
        `Matching allocation months: ${matched.length}; no allocation in ${months.length - matched.length} other saved-budget months`,
        `Saved allocations in matching months: ${money(allocation)}`,
        `Category budget activity in exactly those dates: ${money(spent)}`,
        `Category remaining across matching months: ${money(allocation - spent)}`,
        `Monthly examples (${isShort ? 'all matched months' : 'bounded recent and largest overruns'}): ${examples.map(entry => `${entry.key} allocation ${money(entry.allocations.get(category)!)}, activity ${money(entry.byCategory.get(category) ?? zero)}, remaining ${money(entry.allocations.get(category)! - (entry.byCategory.get(category) ?? zero))}`).join('; ')}`,
        'A saved zero allocation does not prove a deliberate no-spending rule. Missing allocations are not zero.',
      ], {
        measures: [
          { label: 'Saved allocation', value: money.amount(allocation), unit: 'currency' },
          { label: 'Category budget activity', value: money.amount(spent), unit: 'currency' },
          { label: 'Remaining', value: money.amount(allocation - spent), unit: 'currency' },
          { label: 'Allocated months', value: matched.length, unit: 'count' },
          ...(candidate.greatestOverrun > 0 ? [{ label: 'Largest monthly overrun',
            value: money.amount(candidate.greatestOverrun), unit: 'currency' as const }] : []),
        ],
        context: `Only months with a saved ${category} allocation are compared. A missing allocation is not a zero limit.`,
      }, category));
  }
  return findings;
}

function fingerprint(parts: unknown): string {
  const text = JSON.stringify(parts);
  let first = 2166136261;
  let second = 2246822519;
  for (let i = 0; i < text.length; i++) {
    first = Math.imul(first ^ text.charCodeAt(i), 16777619);
    second = Math.imul(second ^ text.charCodeAt(i), 3266489917);
  }
  return `${text.length}-${(first >>> 0).toString(16)}-${(second >>> 0).toString(16)}`;
}

export function buildInsightEvidence(input: {
  transactions: Transaction[];
  budgets: Record<string, BudgetPeriod>;
  scope: InsightScope;
  currencyCode: string;
  today: Date;
  endingMonth?: Date;
  months?: number;
}): InsightEvidence | null {
  const { transactions, budgets, scope, today } = input;
  const baseCurrency = getCurrencyByCode(input.currencyCode);
  if (!baseCurrency) throw new Error('Insights require a recognized configured currency.');
  if (!validDate(today)) throw new Error('Insights require a valid calculation date.');
  const rows = sourceRows(transactions, scope);
  if (!rows.length) return null;
  if (scope === 'credit_card' && !input.endingMonth) return null;
  const { main, comparison } = scope === 'all'
    ? dashboardWindows(rows, today)
    : cardWindows(input.endingMonth!, input.months ?? 3, today);
  const mainRows = rows.filter(row => inWindow(row.date, main));
  const checkedRows = monetaryRows(mainRows, SPENDING_ROLES);
  const readiness = transactionMoney(checkedRows, baseCurrency);
  const currency = resolvedMoneyCurrency(readiness, baseCurrency);
  const currencyCode = currency.code;
  const header = {
    version: 1 as const, scope, currencyCode, start: day(main.start), end: day(main.end),
    observedRows: mainRows.length,
  };
  const blocked = (monetaryIssue: string): InsightEvidence => ({
    ...header, monetaryIssue, findings: [], identity: fingerprint({ ...header, monetaryIssue }),
  });
  const issue = moneyIssue(readiness);
  if (issue) return blocked(issue);

  const money = evidenceMoney(currency);
  let findings: EvidenceFinding[];
  try {
    const totals = windowTotals(mainRows, main, money);
    findings = [
      ...categoryFindings(totals, main, scope, mainRows, baseCurrency, currencyCode, money),
      ...merchantFindings(mainRows, main, scope, money),
      ...purchaseFindings(mainRows, main, scope, money),
    ];
  } catch (error) {
    if (!(error instanceof BudgetAmountError)) throw error;
    return blocked(`Spending cannot be calculated accurately in ${currencyCode}.`);
  }

  // A previous period or saved budget can be unusable on its own. Neither
  // should prevent an explanation of valid spending in the selected period.
  let budgetNotice: string | undefined;
  const first = month(main.start);
  const last = month(main.end);
  if (Object.keys(budgets).some(key => key >= first && key <= last)) {
    if (currencyCode !== baseCurrency.code) {
      budgetNotice = `Budget comparisons omitted. Spending in ${currencyCode} cannot be compared with saved ${baseCurrency.code} budgets without conversion.`;
    } else {
      try {
        const budgetRows = transactions.filter(row => validDate(row.date) && inWindow(row.date, main) && budgets[month(row.date)]);
        const history = monthlyActivity(budgetRows, main.start, addMonths(startOfMonth(main.end), 1), baseCurrency);
        findings.push(...budgetFindings(history, main, scope, budgets, money));
        if (history.excluded.length) {
          budgetNotice = `Budget comparisons use only ${currencyCode} activity. ${exclusionText(history.excluded)}`;
        }
      } catch (error) {
        if (!(error instanceof BudgetHistoryError || error instanceof BudgetAmountError)) throw error;
        budgetNotice = `Budget comparisons omitted. Budget amounts cannot be calculated accurately in ${currencyCode}.`;
      }
    }
  }

  let comparisonNotice: string | undefined;
  const prior = monetaryRows(rows, SPENDING_ROLES, undefined, comparison);
  const conflict = moneyIssue(transactionMoney([...checkedRows, ...prior], baseCurrency));
  if (conflict) {
    comparisonNotice = `Period comparison omitted. ${conflict}`;
  } else {
    try {
      const change = comparisonFinding(rows, main, comparison, scope, today, money);
      if (change) findings.push(change);
    } catch (error) {
      if (!(error instanceof BudgetAmountError)) throw error;
      comparisonNotice = `Period comparison omitted. The change cannot be calculated accurately in ${currencyCode}.`;
    }
  }

  // Fingerprint what the model and Explore actually receive. Completed
  // windows do not expire at midnight or on unrelated ledger edits.
  const evidence = { ...header, findings, budgetNotice, comparisonNotice };
  return { ...evidence, identity: fingerprint(evidence) };
}
