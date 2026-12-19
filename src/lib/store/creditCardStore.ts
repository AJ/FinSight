import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { v4 as uuidv4 } from 'uuid';
import {
  CreditCardStatement,
  DueDateItem,
  UtilizationResult,
  CardComparison,
  CashbackAnalysis,
  RewardPointsAnalysis,
  RewardPointsSummary,
} from '@/types/creditCard';
import { Transaction, SourceType } from '@/types';
import { getDaysUntilDue } from '@/lib/creditCard/dueDateUrgency';
import { outstandingOf, mostRecentPerCard, computeUtilization, rolesOf, spendingContributionOf, cardAmountCoverage } from '@/lib/analytics';
import { isKnownAmount, sumKnownAmounts, type AmountCoverage } from '@/lib/statements/amountCoverage';
import { readStatementDate, statementDateEvidence, selectLatestStatement } from '@/lib/statements/statementDates';
import { addDays, isSameDay, startOfDay } from 'date-fns';
import { calendarDateKey, monthKey } from '@/lib/dateFormatter';
import { cardStatementKey, hasMalformedCardIdentity } from '@/lib/statements/identity';
import { checkRewardDetails, rewardCollectionSignature } from '@/lib/creditCard/rewardDetails';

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
    const raw: unknown = stmt.rewardPoints.expiringNextDate;
    const dated = raw instanceof Date || (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(raw));
    rehydrated.rewardPoints = {
      ...stmt.rewardPoints,
      expiringNextDate: dated ? readStatementDate(raw) ?? undefined : undefined,
    };
    if (!dated && typeof raw === 'string' && raw.trim() && stmt.rewardPoints.expiry == null) {
      rehydrated.rewardPoints.expiry = [{ label: raw.trim(), date: null, days: null,
        basis: 'unspecified', points: stmt.rewardPoints.expiringNext ?? null }];
    }
  }

  return rehydrated;
}

function groupRewardStatements(history: CreditCardStatement[], now: Date) {
  const statements: CreditCardStatement[] = [];
  const byCard = new Map<string, CreditCardStatement[]>();
  for (const statement of history) {
    const date = statementDateEvidence(statement).date;
    if (date && date > now) continue;
    statements.push(statement);
    const key = cardStatementKey(statement);
    const group = byCard.get(key);
    if (group) group.push(statement);
    else byCard.set(key, [statement]);
  }
  return { statements, byCard, excludedFutureCount: history.length - statements.length };
}

// Compare only the current snapshot. Activity is summed over the statement history.
function pointsSnapshot({ rewardPoints: rewards }: CreditCardStatement) {
  const balance = isKnownAmount(rewards?.closingBalance) ? rewards.closingBalance : null;
  const details = checkRewardDetails({ changes: rewards?.changes, expiry: rewards?.expiry }).data;
  const legacyDate = readStatementDate(rewards?.expiringNextDate);
  const legacyPoints = rewards?.expiringNext;
  if (details.expiry == null && isKnownAmount(legacyPoints)) {
    if (legacyPoints === 0) details.expiry = [];
    else if (legacyDate && legacyPoints > 0) {
      details.expiry = [{ label: 'Expires', points: legacyPoints, date: calendarDateKey(legacyDate),
        days: null, basis: 'unspecified' }];
    }
  }
  const signature = JSON.stringify([balance,
    details.changes && rewardCollectionSignature(details.changes),
    details.expiry && rewardCollectionSignature(details.expiry)]);
  return { balance, details, signature };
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
  getStatementsByIssuer: (issuer: string) => CreditCardStatement[];
  getAllUniqueCards: () => { cardIssuer: string; cardLastFour: string; cardHolder?: string; identityKey: string; statementId?: string }[];
  getTotalOutstanding: () => AmountCoverage;
  getTotalCreditLimit: () => AmountCoverage;
  getUtilization: (asOf?: Date) => UtilizationResult;
  getDueDates: (now?: Date) => DueDateItem[];
  getCardComparison: (transactions: Transaction[], periodStart: Date, periodEnd: Date) => CardComparison[];
  // New queries
  getUnpaidStatements: () => CreditCardStatement[];
  getCashbackAnalysis: (now?: Date) => CashbackAnalysis;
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

      getStatementsByIssuer: (issuer) =>
        get().statements.filter((s) => s.cardIssuer === issuer),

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
        const dueDates: DueDateItem[] = [];
        // Select before testing payment status so paying a bill cannot revive the previous month's debt.
        for (const recent of mostRecentPerCard(get().statements, now)) {
          if (outstandingOf(recent) === 0) continue;

          const dueDate = readStatementDate(recent.paymentDueDate);
          const daysUntilDue = dueDate ? getDaysUntilDue(dueDate, now) : null;

          dueDates.push({
            cardIssuer: recent.cardIssuer,
            cardLastFour: recent.cardLastFour,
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

      getCashbackAnalysis: (now = new Date()) => {
        const { statements, byCard, excludedFutureCount } = groupRewardStatements(get().statements, now);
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
          excludedFutureCount,
          totalCashbackAllCards: statements.length === 0 && excludedFutureCount ? null : coverage.value,
          coverage,
          byCard: byCardArray,
        };
      },

      getRewardPointsAnalysis: (now = new Date()) => {
        const { statements, byCard, excludedFutureCount } = groupRewardStatements(get().statements, now);
        const expiringSoon: RewardPointsAnalysis['expiringSoon'] = [];
        const today = startOfDay(now);
        const horizon = addDays(today, 90);
        const byCardArray: RewardPointsSummary[] = Array.from(byCard.values()).map(history => {
          const { statement: latest, evidence, ambiguous } = selectLatestStatement(history);
          const snapshot = pointsSnapshot(latest);
          // Time of day and record ID cannot resolve two reports for the same statement day.
          const snapshotConflict = history.some(row => {
            if (row === latest) return false;
            const date = statementDateEvidence(row).date;
            const tied = date && evidence.date ? isSameDay(date, evidence.date) : date === evidence.date;
            return tied && pointsSnapshot(row).signature !== snapshot.signature;
          });
          const reportedDetails = snapshotConflict ? undefined : snapshot.details;
          const earnedCoverage = sumKnownAmounts(history.map(s => ({ id: s.id, amount: s.rewardPoints?.earned })));
          const redeemedCoverage = sumKnownAmounts(history.map(s => ({ id: s.id, amount: s.rewardPoints?.redeemed })));
          const expiredCoverage = sumKnownAmounts(history.map(s => ({ id: s.id, amount: s.rewardPoints?.expired })));
          const expiryKnown = reportedDetails?.expiry != null;
          for (const entry of reportedDetails?.expiry ?? []) {
            const date = readStatementDate(entry.date);
            if (date && entry.points !== null && entry.points > 0 && date >= today && date <= horizon) {
              expiringSoon.push({ cardIssuer: latest.cardIssuer, cardLastFour: latest.cardLastFour,
                points: entry.points, expiryDate: date });
            }
          }
          return { identityKey: cardStatementKey(latest), cardIssuer: latest.cardIssuer, cardLastFour: latest.cardLastFour,
            snapshotConflict, evidence, ambiguous, currentBalance: snapshotConflict ? null : snapshot.balance,
            totalEarned: earnedCoverage.value, totalRedeemed: redeemedCoverage.value, totalExpired: expiredCoverage.value,
            earnedCoverage, redeemedCoverage, expiredCoverage, expiryKnown,
            reportedDetails, reportedStatementDate: readStatementDate(latest.statementDate) };
        });
        const coverage = sumKnownAmounts(byCardArray.map(c => ({ id: `${c.cardIssuer} ****${c.cardLastFour}`, amount: c.currentBalance })));
        const identityUnavailable = statements.some(hasMalformedCardIdentity);
        const totalPointsAllCards = identityUnavailable || (!statements.length && excludedFutureCount) ? null : coverage.value;
        return {
          excludedFutureCount, totalPointsAllCards,
          coverage: { ...coverage, value: totalPointsAllCards },
          identityUnavailable,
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
