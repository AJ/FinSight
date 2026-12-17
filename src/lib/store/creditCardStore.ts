import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { v4 as uuidv4 } from 'uuid';
import {
  CreditCardStatement,
  PaymentBehavior,
  DueDateItem,
  UtilizationResult,
  CardComparison,
  PaymentStrategy,
  PaymentRecommendation,
  DebtTrapAnalysis,
  CashbackAnalysis,
  RewardPointsAnalysis,
  RewardPointsSummary,
} from '@/types/creditCard';
import { Transaction, SourceType } from '@/types';
import {
  calculateAvalanche,
  calculateSnowball,
} from '@/lib/creditCard/paymentStrategy';
import {
  calculateDebtTrapAnalysis,
} from '@/lib/creditCard/revolvingDetector';
import {
  getAPRForIssuer,
} from '@/lib/creditCard/constants';
import { getDaysUntilDue } from '@/lib/creditCard/dueDateUrgency';
import { outstandingOf, mostRecentPerCard, computeUtilization, rolesOf, spendingContributionOf, cardAmountCoverage } from '@/lib/analytics';
import { isKnownAmount, sumKnownAmounts, type AmountCoverage } from '@/lib/statements/amountCoverage';
import { readStatementDate, statementDateEvidence, selectLatestStatement } from '@/lib/statements/statementDates';
import { monthKey } from '@/lib/dateFormatter';
import { summarizeStatementPayments } from '@/lib/creditCard/paymentAssessment';
import { repaymentDecimalPlaces } from '@/lib/creditCard/repaymentMoney';
import { useSettingsStore } from './settingsStore';
import { cardStatementKey, hasMalformedCardIdentity, identityText } from '@/lib/statements/identity';
import { checkRewardDetails } from '@/lib/creditCard/rewardDetails';

/** Ensure a value is a proper Date object */
function toDate(v: Date | string): Date {
  return v instanceof Date ? v : new Date(v);
}

/** Rehydrate date fields in a statement */
function rehydrateStatement(stmt: CreditCardStatement): CreditCardStatement {
  const rehydrated: CreditCardStatement = {
    ...stmt,
    parseDate: toDate(stmt.parseDate),
    statementPeriod: {
      start: readStatementDate(stmt.statementPeriod?.start),
      end: readStatementDate(stmt.statementPeriod?.end),
    },
    statementDate: readStatementDate(stmt.statementDate),
    paymentDueDate: readStatementDate(stmt.paymentDueDate),
    lastTransactionDate: readStatementDate(stmt.lastTransactionDate),
    // Ensure isPaid has a default value
    isPaid: stmt.isPaid ?? false,
  };

  // Rehydrate paidDate if present
  if (stmt.paidDate) {
    rehydrated.paidDate = readStatementDate(stmt.paidDate) ?? undefined;
  }

  // Rehydrate rewardPoints.expiringNextDate if present
  if (stmt.rewardPoints?.expiringNextDate) {
    rehydrated.rewardPoints = {
      ...stmt.rewardPoints,
      expiringNextDate: readStatementDate(stmt.rewardPoints.expiringNextDate) ?? undefined,
    };
  }

  return rehydrated;
}

interface CreditCardStore {
  statements: CreditCardStatement[];
  isParsing: boolean;

  // Actions
  addStatement: (statement: CreditCardStatement) => void;
  addStatements: (statements: CreditCardStatement[]) => void;
  clearStatements: () => void;
  markStatementPaid: (statementId: string, paidDate: Date, paidAmount?: number) => void;
  updateStatement: (statementId: string, updates: Partial<CreditCardStatement>) => void;

  // Queries
  getStatementsByCard: (cardIssuer: string, cardLastFour: string) => CreditCardStatement[];
  getStatementsByIssuer: (issuer: string) => CreditCardStatement[];
  getMostRecentStatement: (cardIssuer: string, cardLastFour: string, statementId?: string) => CreditCardStatement | undefined;
  getAllUniqueCards: () => { cardIssuer: string; cardLastFour: string; cardHolder?: string; identityKey: string; statementId?: string }[];
  getTotalOutstanding: () => AmountCoverage;
  getTotalCreditLimit: () => AmountCoverage;
  getUtilization: (asOf?: Date) => UtilizationResult;
  getDueDates: (now?: Date) => DueDateItem[];
  getPaymentBehavior: (months: number, now?: Date, endingMonth?: Date) => PaymentBehavior;
  getCardComparison: (transactions: Transaction[], periodStart: Date, periodEnd: Date) => CardComparison[];
  // New queries
  getUnpaidStatements: () => CreditCardStatement[];
  getPaymentRecommendations: (availableAmount: number, strategy: PaymentStrategy, decimalPlaces?: number) => PaymentRecommendation & { missingCards: string[] };
  getDebtTrapAnalysis: () => DebtTrapAnalysis;
  getCashbackAnalysis: () => CashbackAnalysis;
  getRewardPointsAnalysis: (now?: Date) => RewardPointsAnalysis;
}

export const useCreditCardStore = create<CreditCardStore>()(
  persist(
    (set, get) => ({
      statements: [],
      isParsing: false,

      addStatement: (statement) =>
        set((state) => ({
          statements: [...state.statements, rehydrateStatement(statement)],
        })),

      addStatements: (newStatements) =>
        set((state) => ({
          statements: [...state.statements, ...newStatements.map(rehydrateStatement)],
        })),

      clearStatements: () =>
        set({ statements: [] }),

      getStatementsByCard: (cardIssuer, cardLastFour) =>
        get().statements.filter(
          (s) => s.cardIssuer === cardIssuer && s.cardLastFour === cardLastFour
        ),

      getStatementsByIssuer: (issuer) =>
        get().statements.filter((s) => s.cardIssuer === issuer),

      getMostRecentStatement: (cardIssuer, cardLastFour, statementId) => {
        if (statementId) return get().statements.find(statement => statement.id === statementId);
        const cardStatements = get().getStatementsByCard(cardIssuer, cardLastFour);
        return selectLatestStatement(cardStatements).statement;
      },

      getAllUniqueCards: () => {
        const cardMap = new Map<string, { cardIssuer: string; cardLastFour: string; cardHolder?: string; identityKey: string; statementId?: string }>();

        for (const stmt of get().statements) {
          const key = cardStatementKey(stmt);
          if (!cardMap.has(key)) {
            cardMap.set(key, {
              cardIssuer: stmt.cardIssuer,
              cardLastFour: stmt.cardLastFour,
              cardHolder: stmt.cardHolder,
              identityKey: key,
              statementId: hasMalformedCardIdentity(stmt) ? stmt.id : undefined,
            });
          }
        }

        return Array.from(cardMap.values());
      },

      getTotalOutstanding: () => cardAmountCoverage(get().statements, outstandingOf),

      getTotalCreditLimit: () => cardAmountCoverage(get().statements, s => s.creditLimit),

      getUtilization: (asOf = new Date()) => computeUtilization(get().statements, asOf),

      getDueDates: (now = new Date()) => {
        const uniqueCards = get().getAllUniqueCards();
        const dueDates: DueDateItem[] = [];

        for (const card of uniqueCards) {
          const recent = get().getMostRecentStatement(card.cardIssuer, card.cardLastFour, card.statementId);
          // A known zero bill has no payment obligation. Missing dues stay visible.
          if (!recent || outstandingOf(recent) === 0) continue;

          const dueDate = readStatementDate(recent.paymentDueDate);
          const daysUntilDue = dueDate ? getDaysUntilDue(dueDate, now) : null;

          dueDates.push({
            cardIssuer: card.cardIssuer,
            cardLastFour: card.cardLastFour,
            statementId: recent.id,
            dueDate,
            totalDue: recent.totalDue,
            minimumDue: recent.minimumDue,
            daysUntilDue,
            isOverdue: daysUntilDue !== null && daysUntilDue < 0,
          });
        }

        return dueDates.sort((a, b) => (a.daysUntilDue ?? Infinity) - (b.daysUntilDue ?? Infinity) || 0);
      },

      getPaymentBehavior: (months, now = new Date(), endingMonth = now) => {
        if (!Number.isInteger(months) || months <= 0 ||
          !Number.isFinite(now.getTime()) || !Number.isFinite(endingMonth.getTime())) {
          throw new Error('Payment history requires positive whole months and valid dates');
        }
        const { statements } = get();
        const cutoffDate = new Date(endingMonth.getFullYear(), endingMonth.getMonth() - months + 1, 1);
        const nextMonth = new Date(endingMonth.getFullYear(), endingMonth.getMonth() + 1, 1);
        // Calendar selection and evidence cutoff are separate: future instants stay excluded.
        const periodEnd = new Date(nextMonth.getTime() - 1);

        const undatedStatementCount = statements.filter(s => !statementDateEvidence(s).date).length;
        const recentStatements = statements.filter(s => {
          const date = statementDateEvidence(s).date;
          return date && date >= cutoffDate && date <= periodEnd && date <= now;
        });

        if (recentStatements.length === 0) {
          return {
            paymentEvidence: summarizeStatementPayments([]),
            fullPayRate: null,
            onTimeRate: null,
            undatedStatementCount,
            unknownDueDateCount: 0,
            totalInterestPaid: 0,
            interestCoverage: sumKnownAmounts([]),
            fullPayEligibleCount: 0,
            onTimeEligibleCount: 0,
            statementCount: 0,
            period: { start: cutoffDate, end: periodEnd },
          };
        }

        // Summary credits concern earlier debt and can include refunds/cashback.
        // No saved allocation establishes full payment or actual payment timing.
        const paymentEvidence = summarizeStatementPayments(recentStatements);
        const knownDueStatements = recentStatements.filter(s => readStatementDate(s.paymentDueDate));

        // Calculate total interest paid
        const interestCoverage = sumKnownAmounts(recentStatements.map(s => ({ id: s.id, amount: s.interestCharged })));

        return {
          paymentEvidence,
          fullPayRate: null,
          onTimeRate: null,
          undatedStatementCount,
          unknownDueDateCount: recentStatements.length - knownDueStatements.length,
          totalInterestPaid: interestCoverage.value,
          interestCoverage,
          fullPayEligibleCount: 0,
          onTimeEligibleCount: 0,
          statementCount: recentStatements.length,
          period: { start: cutoffDate, end: periodEnd },
        };
      },

      getCardComparison: (transactions, periodStart, periodEnd) => {
        if (!Number.isFinite(periodStart.getTime()) || !Number.isFinite(periodEnd.getTime()) || periodStart > periodEnd) {
          throw new Error('Card comparison requires a valid ordered period');
        }
        const { statements } = get();
        const utilization = get().getUtilization();
        const cards = new Map<string, CardComparison>();
        const ensureCard = (issuer?: string, lastFour?: string) => {
          const known = Boolean(issuer && lastFour);
          const key = known ? JSON.stringify([issuer, lastFour]) : '__unknown_card';
          let card = cards.get(key);
          if (!card) {
            // The spending period can be historical. The utilization date and ratio
            // must both describe the same current statement.
            const snapshot = known ? utilization.perCard.get(`${issuer}-${lastFour}`) : undefined;
            card = { key, cardIssuer: known ? issuer! : '', cardLastFour: known ? lastFour! : '',
              cardLabel: known ? `${issuer} ****${lastFour}` : 'Unknown card',
              totalSpend: 0, transactionCount: 0, categoryBreakdown: {}, cashback: 0,
              utilization: snapshot?.utilization ?? null,
              utilizationDate: snapshot?.dateEvidence ?? { date: null, basis: null },
              utilizationNote: [snapshot?.ambiguous ? 'Statement ordering is uncertain; this is the best-effort selected snapshot.' : undefined,
                snapshot?.reason].filter(Boolean).join(' ') || undefined,
            };
            cards.set(key, card);
          }
          return card;
        };
        for (const statement of statements) ensureCard(statement.cardIssuer, statement.cardLastFour);
        for (const transaction of transactions) {
          if (transaction.sourceType !== SourceType.CreditCard) continue;
          const date = toDate(transaction.date);
          if (!Number.isFinite(date.getTime()) || date < periodStart || date > periodEnd) continue;
          const roles = rolesOf(transaction);
          if (!roles.some(role => role === 'spend' || role === 'spendOffset' || role === 'cardCashback')) continue;
          const card = ensureCard(transaction.cardIssuer, transaction.cardLastFour);
          const contribution = spendingContributionOf(transaction);
          card.totalSpend += contribution.grossSpend - contribution.spendRefunds - contribution.cardCashback;
          card.cashback += contribution.cardCashback;
          card.transactionCount++;
          // General cashback has no evidence tying it to a purchase category.
          if (roles.includes('spend') || roles.includes('spendOffset')) {
            const category = transaction.category?.id || 'uncategorized';
            card.categoryBreakdown[category] = (card.categoryBreakdown[category] ?? 0) + contribution.grossSpend - contribution.spendRefunds;
          }
        }
        return [...cards.values()].sort((a, b) => b.totalSpend - a.totalSpend || a.key.localeCompare(b.key));
      },

      // New actions
      markStatementPaid: (statementId, paidDate, paidAmount) =>
        set((state) => ({
          statements: state.statements.map((s) =>
            s.id === statementId
              ? { ...s, isPaid: true, paidDate, paidAmount: paidAmount ?? s.totalDue ?? undefined }
              : s
          ),
        })),

      updateStatement: (statementId, updates) =>
        set((state) => ({
          statements: state.statements.map((s) =>
            s.id === statementId ? { ...s, ...updates } : s
          ),
        })),

      // New queries
      getUnpaidStatements: () => {
        const { statements } = get();
        return statements
          .filter((s) => !s.isPaid)
          .sort((a, b) => (readStatementDate(a.paymentDueDate)?.getTime() ?? Infinity) -
            (readStatementDate(b.paymentDueDate)?.getTime() ?? Infinity) || 0);
      },

      getPaymentRecommendations: (availableAmount, strategy, decimalPlaces = repaymentDecimalPlaces(useSettingsStore.getState().currency.code)) => {
        const cardsWithDebt = mostRecentPerCard(get().statements).flatMap(recent => {
          const balance = outstandingOf(recent);
          const apr = getAPRForIssuer(recent.cardIssuer, recent.apr);
          return balance === null || balance > 0 ? [{ issuer: identityText(recent.cardIssuer), lastFour: identityText(recent.cardLastFour), balance,
            identityUnavailable: hasMalformedCardIdentity(recent),
            minimumDue: recent.minimumDue,
            apr, aprAssumed: recent.apr !== apr }] : [];
        });
        return strategy === 'avalanche' ? calculateAvalanche(cardsWithDebt, availableAmount, decimalPlaces)
          : calculateSnowball(cardsWithDebt, availableAmount, decimalPlaces);
      },

      getDebtTrapAnalysis: () => {
        const { statements } = get();
        return calculateDebtTrapAnalysis(statements);
      },

      getCashbackAnalysis: () => {
        const { statements } = get();
        const byCard = new Map<string, CreditCardStatement[]>();
        for (const stmt of statements) {
          const key = cardStatementKey(stmt);
          byCard.set(key, [...(byCard.get(key) ?? []), stmt]);
        }
        const amounts = (rows: CreditCardStatement[]) => sumKnownAmounts(rows.map(s => ({ id: s.id, amount: s.cashbackEarned })));
        const byCardArray = Array.from(byCard.values()).map(history => {
          const periods = new Map<string, CreditCardStatement[]>();
          for (const stmt of history) {
            const date = statementDateEvidence(stmt).date;
            const period = date ? monthKey(date) : 'Date unknown';
            periods.set(period, [...(periods.get(period) ?? []), stmt]);
          }
          const coverage = amounts(history);
          return {
            identityKey: cardStatementKey(history[0]),
            cardIssuer: history[0].cardIssuer,
            cardLastFour: history[0].cardLastFour,
            totalCashback: coverage.value,
            coverage,
            cashbackByPeriod: Array.from(periods.entries())
              .map(([period, rows]) => { const coverage = amounts(rows); return { period, cashback: coverage.value, coverage }; })
              .sort((a, b) => a.period.localeCompare(b.period)),
          };
        });
        const coverage = amounts(statements);
        return {
          totalCashbackAllCards: coverage.value,
          coverage,
          byCard: byCardArray,
        };
      },

      getRewardPointsAnalysis: (now = new Date()) => {
        const { statements } = get();
        const expiringSoon: RewardPointsAnalysis['expiringSoon'] = [];
        const rewardStatements = new Map<string, CreditCardStatement[]>();
        for (const statement of statements) {
          const key = cardStatementKey(statement);
          rewardStatements.set(key, [...(rewardStatements.get(key) ?? []), statement]);
        }
        const horizon = new Date(now); horizon.setDate(horizon.getDate() + 90);
        const byCardArray: RewardPointsSummary[] = Array.from(rewardStatements.values()).map(history => {
          const latest = selectLatestStatement(history).statement!;
          const rewards = latest.rewardPoints;
          const reportedDetails = checkRewardDetails({ changes: rewards?.changes, expiry: rewards?.expiry }).data;
          const earnedCoverage = sumKnownAmounts(history.map(s => ({ id: s.id, amount: s.rewardPoints?.earned })));
          const redeemedCoverage = sumKnownAmounts(history.map(s => ({ id: s.id, amount: s.rewardPoints?.redeemed })));
          const expiredCoverage = sumKnownAmounts(history.map(s => ({ id: s.id, amount: s.rewardPoints?.expired })));
          const expiryDate = readStatementDate(rewards?.expiringNextDate);
          const expiryKnown = reportedDetails.expiry != null
            || (isKnownAmount(rewards?.expiringNext) && (rewards.expiringNext === 0 || expiryDate !== null));
          if (reportedDetails.expiry != null) {
            for (const entry of reportedDetails.expiry) {
              const date = readStatementDate(entry.date);
              // Only a printed exact date supports a current expiry alert.
              // Relative/undated buckets remain visible as statement information.
              if (date && entry.points !== null && entry.points > 0 && date >= now && date <= horizon) {
                expiringSoon.push({ cardIssuer: latest.cardIssuer, cardLastFour: latest.cardLastFour,
                  points: entry.points, expiryDate: date });
              }
            }
          } else if (expiryDate && rewards && isKnownAmount(rewards.expiringNext) && rewards.expiringNext > 0 && expiryDate >= now && expiryDate <= horizon) {
            expiringSoon.push({ cardIssuer: latest.cardIssuer, cardLastFour: latest.cardLastFour,
              points: rewards.expiringNext, expiryDate });
          }
          return { identityKey: cardStatementKey(latest), cardIssuer: latest.cardIssuer, cardLastFour: latest.cardLastFour,
            currentBalance: isKnownAmount(rewards?.closingBalance) ? rewards.closingBalance : null,
            totalEarned: earnedCoverage.value, totalRedeemed: redeemedCoverage.value, totalExpired: expiredCoverage.value,
            earnedCoverage, redeemedCoverage, expiredCoverage, expiryKnown,
            reportedDetails, reportedStatementDate: readStatementDate(latest.statementDate) };
        });
        const coverage = sumKnownAmounts(byCardArray.map(c => ({ id: `${c.cardIssuer} ****${c.cardLastFour}`, amount: c.currentBalance })));
        return {
          totalPointsAllCards: statements.some(hasMalformedCardIdentity) ? null : coverage.value,
          coverage: statements.some(hasMalformedCardIdentity) ? { ...coverage, value: null } : coverage,
          identityUnavailable: statements.some(hasMalformedCardIdentity),
          byCard: byCardArray,
          expiringSoon: expiringSoon.sort((a, b) => a.expiryDate.getTime() - b.expiryDate.getTime()),
        };
      },
    }),
    {
      name: 'credit-card-storage',
      merge: (persistedState, currentState) => {
        const merged = { ...currentState, ...(persistedState as Partial<typeof currentState>) };
        if (merged.statements) {
          merged.statements = merged.statements.map(rehydrateStatement);
        }
        return merged;
      },
    }
  )
);

/**
 * Create a new CreditCardStatement with generated ID
 */
export function createCreditCardStatement(
  data: Omit<CreditCardStatement, 'id'>
): CreditCardStatement {
  return {
    ...data,
    id: uuidv4(),
  };
}
