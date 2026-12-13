import { computeFlowMetrics } from '@/lib/analytics';
import type { Period } from '@/lib/analytics';
import type { Transaction } from '@/models/Transaction';
import { SourceType } from '@/models/SourceType';

export interface HealthMetric {
  label: string;
  value: number;
  max: number;
  status: string;
  statusType: 'good' | 'warning' | 'bad';
}

export interface FinancialHealthResult {
  totalIncome: number;
  totalExpenses: number;
  totalInvestments: number;
  totalDebtPayments: number;
  totalSavings: number;
  savingsRate: number;
  savingsTrend: number;
  score: number | null;
  scoreLabel: string;
  metrics: HealthMetric[];
  projectedAnnualSavings: number;
  monthDisplay: string;
  isNegativeSavings: boolean;
  isPartial: boolean;
  coveragePercent: number;
  hasData: true;
}

export interface HealthScoreInputs {
  savingsRate: number;
  utilizationPercent?: number;
  netPosition?: number;
  monthlyIncome?: number;
  fullPayRate?: number;
  onTimeRate?: number;
  hasBankData: boolean;
  hasCCData: boolean;
}

interface FactorResult {
  name: string;
  score: number;
  weight: number;
  available: boolean;
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function getYearMonth(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

/** The [first-of-month, last-instant-of-month] window for a "YYYY-MM" key. */
function monthPeriod(yearMonth: string): Period {
  const [year, month] = yearMonth.split('-').map(Number);
  return { start: new Date(year, month - 1, 1), end: new Date(year, month, 0, 23, 59, 59, 999) };
}

/** The [min, max] date window spanning a non-empty transaction set. */
function spanPeriod(transactions: Transaction[]): Period {
  let min = Infinity;
  let max = -Infinity;
  for (const t of transactions) {
    const ms = (t.date instanceof Date ? t.date : new Date(t.date)).getTime();
    if (ms < min) min = ms;
    if (ms > max) max = ms;
  }
  return { start: new Date(min), end: new Date(max) };
}

export function calculateSavingsTrend(recentSavings: number, prevSavings: number): number {
  if (prevSavings !== 0) {
    return ((recentSavings - prevSavings) / Math.abs(prevSavings)) * 100;
  }
  if (recentSavings !== 0) {
    return recentSavings > 0 ? 100 : -100;
  }
  return 0;
}

export function calculateSavingsRate(recentSavings: number, recentIncome: number): number {
  if (recentIncome > 0) {
    return (recentSavings / recentIncome) * 100;
  }
  return recentSavings < 0 ? -100 : 0;
}

function scoreSavingsRate(rate: number): number {
  if (rate >= 30) return 100;
  if (rate >= 20) return 80;
  if (rate >= 10) return 60;
  if (rate >= 0) return 40;
  if (rate >= -10) return 20;
  return 0;
}

function scoreUtilization(percent: number): number {
  if (percent <= 10) return 100;
  if (percent <= 30) return 85;
  if (percent <= 50) return 60;
  if (percent <= 70) return 35;
  return 10;
}

function scoreNetPosition(balance: number, monthlyIncome: number): number {
  if (balance > 0 && monthlyIncome > 0 && balance >= monthlyIncome * 0.2) return 100;
  if (balance > 0) return 70;
  if (balance === 0) return 50;
  if (monthlyIncome > 0 && Math.abs(balance) <= monthlyIncome * 0.2) return 40;
  return 10;
}

function scorePaymentBehavior(fullPayRate: number, onTimeRate: number): number {
  return (fullPayRate * 0.6 + onTimeRate * 0.4) * 100;
}

export function calculateFinancialHealthScore(inputs: HealthScoreInputs): {
  score: number | null;
  factors: FactorResult[];
  coverage: number;
  isPartial: boolean;
} {
  const factors: FactorResult[] = [];

  // Savings rate (40%) — always available when there's bank data
  const savingsAvailable = inputs.hasBankData;
  factors.push({
    name: 'Savings Rate',
    score: savingsAvailable ? scoreSavingsRate(inputs.savingsRate) : 0,
    weight: 40,
    available: savingsAvailable,
  });

  // Credit utilization (25%) — CC data required
  const utilAvailable = inputs.hasCCData && inputs.utilizationPercent !== undefined;
  factors.push({
    name: 'Credit Utilization',
    score: utilAvailable ? scoreUtilization(inputs.utilizationPercent!) : 0,
    weight: 25,
    available: utilAvailable,
  });

  // Net Position (20%) — needs bank data
  const netPosAvailable = inputs.hasBankData && inputs.netPosition !== undefined;
  factors.push({
    name: 'Net Position',
    score: netPosAvailable ? scoreNetPosition(inputs.netPosition!, inputs.monthlyIncome ?? 0) : 0,
    weight: 20,
    available: netPosAvailable,
  });

  // Payment behavior (15%) — CC data required
  const payAvail = inputs.hasCCData
    && inputs.fullPayRate !== undefined
    && inputs.onTimeRate !== undefined;
  factors.push({
    name: 'Payment Behavior',
    score: payAvail ? scorePaymentBehavior(inputs.fullPayRate!, inputs.onTimeRate!) : 0,
    weight: 15,
    available: payAvail,
  });

  // Proportional weight redistribution
  const availableFactors = factors.filter(f => f.available);
  const totalAvailableWeight = availableFactors.reduce((sum, f) => sum + f.weight, 0);

  // Redistributing an unknown payment factor can improve the headline score.
  // Missing bill-linked evidence justifies neither a reward nor a penalty.
  if (inputs.hasCCData && !payAvail) {
    return { score: null, factors, coverage: totalAvailableWeight / 100, isPartial: true };
  }
  if (totalAvailableWeight === 0) {
    return { score: 0, factors, coverage: 0, isPartial: true };
  }

  const weightedSum = availableFactors.reduce((sum, f) => sum + f.score * f.weight, 0);
  const score = Math.round(weightedSum / totalAvailableWeight);
  const coverage = totalAvailableWeight / 100;

  // Partial if less than 50% weight coverage (CC-only scenario)
  const isPartial = coverage < 0.5;

  return {
    score: Math.max(0, Math.min(100, score)),
    factors,
    coverage,
    isPartial,
  };
}

export function getScoreLabel(score: number | null): string {
  if (score === null) return 'Not available';
  if (score >= 80) return 'Excellent';
  if (score >= 65) return 'Good';
  if (score >= 45) return 'Fair';
  return 'Needs Work';
}

export function buildHealthMetrics(
  inputs: HealthScoreInputs,
): HealthMetric[] {
  const metrics: HealthMetric[] = [];

  // Savings Rate metric
  if (inputs.hasBankData) {
    const rate = inputs.savingsRate;
    metrics.push({
      label: 'Savings',
      value: Math.max(0, rate),
      max: 100,
      status: rate >= 20 ? 'Excellent' : rate >= 10 ? 'Good' : rate >= 0 ? 'Low' : 'Overspent',
      statusType: rate >= 20 ? 'good' : rate >= 10 ? 'warning' : 'bad',
    });
  }

  // Credit Utilization metric
  if (inputs.hasCCData && inputs.utilizationPercent !== undefined) {
    const util = inputs.utilizationPercent;
    metrics.push({
      label: 'Utilization',
      value: util,
      max: 100,
      status: util <= 10 ? 'Excellent' : util <= 30 ? 'Good' : util <= 50 ? 'OK' : 'High',
      statusType: util <= 30 ? 'good' : util <= 50 ? 'warning' : 'bad',
    });
  }

  // Net Position metric
  if (inputs.hasBankData && inputs.netPosition !== undefined) {
    const bal = inputs.netPosition;
    const income = inputs.monthlyIncome ?? 0;
    const isPositive = bal > 0;
    const isZero = bal === 0;
    const hasBuffer = income > 0 && bal >= income * 0.2;
    const scoreVal = isPositive ? (hasBuffer ? 100 : 70) : (isZero ? 50 : (income > 0 && Math.abs(bal) <= income * 0.2 ? 40 : 10));
    metrics.push({
      label: 'Net Position',
      value: Math.min(100, Math.max(0, scoreVal)),
      max: 100,
      status: isPositive ? (hasBuffer ? 'Strong' : 'Positive') : (isZero ? 'Break-even' : 'Negative'),
      statusType: isPositive ? 'good' : (isZero ? 'warning' : 'bad'),
    });
  }

  // Payment Behavior metric
  if (inputs.hasCCData && inputs.fullPayRate !== undefined && inputs.onTimeRate !== undefined) {
    const score = scorePaymentBehavior(inputs.fullPayRate, inputs.onTimeRate);
    metrics.push({
      label: 'Payments',
      value: score,
      max: 100,
      status: score >= 80 ? 'Excellent' : score >= 60 ? 'Good' : score >= 40 ? 'Fair' : 'Poor',
      statusType: score >= 80 ? 'good' : score >= 60 ? 'warning' : 'bad',
    });
  }

  return metrics;
}

export function computeMonthlyFinancials(
  transactions: Transaction[],
  creditUtilization: number | undefined,
  hasCreditCardData: boolean,
  netPosition?: number,
  fullPayRate?: number,
  onTimeRate?: number,
): FinancialHealthResult | { hasData: false } {
  if (transactions.length === 0) {
    return { hasData: false };
  }

  // Group by month, filtering out transactions with invalid dates
  const byMonth = new Map<string, Transaction[]>();
  const validTransactions: Transaction[] = [];
  for (const t of transactions) {
    const d = t.date instanceof Date ? t.date : new Date(t.date);
    if (isNaN(d.getTime())) continue;
    validTransactions.push(t);
    const key = getYearMonth(d);
    if (!byMonth.has(key)) byMonth.set(key, []);
    byMonth.get(key)!.push(t);
  }

  if (validTransactions.length === 0) {
    return { hasData: false };
  }

  // Compute totals from valid-date transactions only (same set used for monthly grouping).
  // Full bank payments include investments/debt once; identified income is distinct from receipts.
  const flow = computeFlowMetrics(validTransactions, spanPeriod(validTransactions));
  const totalIncome = flow.income;
  const totalExpenses = flow.outflow;
  const totalInvestments = flow.investment;
  const totalDebtPayments = flow.debtPayments;
  const totalSavings = flow.ncf;
  // Preserve the existing bank-NCF rate/score policy; its product meaning is separately deferred.
  const savingsRate = calculateSavingsRate(totalSavings, flow.inflow);

  const sortedMonths = Array.from(byMonth.keys()).sort((a, b) => b.localeCompare(a));
  const recentMonthKey = sortedMonths[0];
  const prevMonthKey = sortedMonths.length > 1 ? sortedMonths[1] : null;
  const recentTxns = byMonth.get(recentMonthKey) || [];
  const prevTxns = prevMonthKey ? byMonth.get(prevMonthKey) || [] : [];

  const recentMonthSavings = computeFlowMetrics(recentTxns, monthPeriod(recentMonthKey)).ncf;
  const prevMonthSavings = prevMonthKey
    ? computeFlowMetrics(prevTxns, monthPeriod(prevMonthKey)).ncf
    : 0;
  const savingsTrend = calculateSavingsTrend(recentMonthSavings, prevMonthSavings);

  // Net Position is a stock (point-in-time), passed in by the caller as bank balance minus CC debt.
  // It is NOT derived from totalSavings (a period flow) — mixing a flow with a stock was the old
  // bug. undefined when no bank anchor exists.
  const hasBankData = validTransactions.some(t => t.sourceType === SourceType.Bank);

  const healthInputs: HealthScoreInputs = {
    savingsRate,
    utilizationPercent: hasCreditCardData && creditUtilization !== undefined ? creditUtilization * 100 : undefined,
    netPosition,
    // Preserve the existing observed-month averaging policy, but supply identified earnings,
    // not borrowing/refunds/cashback as if they were income. This does not redesign score bands.
    monthlyIncome: totalIncome > 0 ? totalIncome / byMonth.size : undefined,
    fullPayRate: hasCreditCardData ? fullPayRate : undefined,
    onTimeRate: hasCreditCardData ? onTimeRate : undefined,
    hasBankData,
    hasCCData: hasCreditCardData,
  };

  const { score, coverage, isPartial } = calculateFinancialHealthScore(healthInputs);
  const metrics = buildHealthMetrics(healthInputs);

  // Period display (matches hero cards' date range)
  const numMonths = byMonth.size;
  let monthDisplay: string;
  if (numMonths <= 1) {
    const [year, month] = recentMonthKey.split('-');
    monthDisplay = `${MONTH_NAMES[parseInt(month) - 1]} ${year}`;
  } else {
    const earliestKey = sortedMonths[sortedMonths.length - 1];
    const [eYear, eMonth] = earliestKey.split('-');
    const [lYear, lMonth] = recentMonthKey.split('-');
    monthDisplay = `${MONTH_NAMES[parseInt(eMonth) - 1]} ${eYear} – ${MONTH_NAMES[parseInt(lMonth) - 1]} ${lYear}`;
  }

  // Projected annual savings based on monthly average
  const avgMonthlySavings = totalSavings / numMonths;

  return {
    totalIncome,
    totalExpenses,
    totalInvestments,
    totalDebtPayments,
    totalSavings,
    savingsRate,
    savingsTrend,
    score,
    scoreLabel: getScoreLabel(score),
    metrics,
    projectedAnnualSavings: avgMonthlySavings * 12,
    monthDisplay,
    isNegativeSavings: totalSavings < 0,
    isPartial,
    coveragePercent: Math.round(coverage * 100),
    hasData: true,
  };
}
