/**
 * Credit Card Bill Analyzer - Type Definitions
 */

import { Currency } from '@/types';
import { Transaction, TransactionSubType } from '@/models/Transaction';
import { VerificationReport } from '@/lib/verification/verificationEngine';
import type { AmountCoverage } from '@/lib/statements/amountCoverage';
import type { DateEvidence } from '@/lib/statements/statementDates';
import type { ReportedRewardDetails } from './rewards';

// Statement type enumeration
export type StatementType = 'bank' | 'credit_card';

// Addon card information
export interface AddonCard {
  cardHolderName: string;
  cardLastFour?: string;
}

// Credit card statement metadata
export interface CreditCardStatement {
  id: string;
  fileName: string;
  parseDate: Date;
  cardLastFour: string;
  cardIssuer: string;
  cardHolder?: string;
  statementPeriod: {
    start: Date | null;
    end: Date | null;
  };
  statementDate: Date | null;
  paymentDueDate: Date | null;
  lastTransactionDate?: Date | null;
  totalDue: number | null;
  minimumDue: number | null;
  creditLimit: number | null;
  availableCredit: number | null;
  previousBalance: number | null;
  paymentsReceived: number | null;
  purchasesAndCharges: number | null;
  interestCharged?: number | null;
  lateFee?: number | null;
  otherCharges?: number | null;
  addonCards?: AddonCard[];
  // Payment status (Feature 1)
  isPaid: boolean;
  paidDate?: Date;
  paidAmount?: number;
  // APR & Min Payment (Feature 2)
  apr?: number;
  monthlyInterestRate?: number;
  minimumPaymentPercent?: number;
  minimumPaymentFloor?: number;
  // Cashback (Feature 6)
  cashbackEarned?: number | null;
  // Reward Points (Feature 7)
  rewardPoints?: ReportedRewardDetails & {
    openingBalance: number | null;
    earned: number | null;
    redeemed: number | null;
    expired: number | null;
    closingBalance: number | null;
    expiringNext?: number;
    expiringNextDate?: Date;
  };
  // Unified verification report.
  verificationReport?: VerificationReport;
}

// Extension fields for Transaction interface (to be merged)
export interface CCTransactionExtension {
  sourceType?: StatementType;
  statementId?: string;
  cardIssuer?: string;
  cardLastFour?: string;
  cardHolder?: string;
  localCurrency?: Currency;
  originalCurrency?: Currency;
  originalAmount?: number;
  isInternational?: boolean;
  transactionSubType?: TransactionSubType;
}

// Payment behavior metrics
export interface PaymentEvidenceSummary {
  userConfirmedCount: number;
  noBalanceCount: number;
  unknownSettlementCount: number;
  noLateFeeCount: number;
  lateFeeCount: number;
  unknownLateFeeCount: number;
}

export interface PaymentBehavior {
  paymentEvidence: PaymentEvidenceSummary;
  fullPayRate: number | null;
  onTimeRate: number | null;
  undatedStatementCount: number;
  unknownDueDateCount: number;
  totalInterestPaid: number | null;
  interestCoverage: AmountCoverage;
  fullPayEligibleCount: number;
  onTimeEligibleCount: number;
  statementCount: number;
  period: {
    start: Date;
    end: Date;
  };
}

// Financial health score
export interface FinancialHealthScore {
  score: number;
  components: {
    utilization: { value: number; score: number };
    fullPayRate: { value: number; score: number };
    onTimeRate: { value: number; score: number };
    spendingTrend: { value: number; score: number };
  };
  calculatedAt: Date;
}

// LLM type detection result
export interface TypeDetectionResult {
  statementType: StatementType | 'unknown';
  confidence: number;
}

// CC extraction result from LLM
export interface CCExtractionResult {
  statement: {
    cardLastFour: string;
    cardIssuer: string;
    cardHolder?: string;
    statementPeriodStart: string;
    statementPeriodEnd: string;
    statementDate: string;
    paymentDueDate: string;
    totalDue: number;
    minimumDue: number;
    creditLimit: number;
    availableCredit: number;
    previousBalance: number;
    paymentsReceived: number;
    purchasesAndCharges: number;
    interestCharged?: number;
    lateFee?: number;
    otherCharges?: number;
    addonCards?: AddonCard[];
    // New extraction fields
    apr?: number;
    monthlyInterestRate?: number;
    minimumPaymentPercent?: number;
    minimumPaymentFloor?: number;
    cashbackEarned?: number;
    rewardPoints?: {
      openingBalance: number;
      earned: number;
      redeemed: number;
      expired: number;
      closingBalance: number;
      expiringNext?: number;
      expiringNextDate?: string;
    };
  };
  transactions: CCExtractedTransaction[];
}

// Transaction extracted from CC statement (LLM output format)
export interface CCExtractedTransaction {
  date: string;
  description: string;
  amount: number;
  localCurrency?: string;        // ISO code of card/local statement currency (e.g., "INR")
  originalCurrency?: string;     // Original ISO currency code for international transactions (e.g., "USD")
  originalAmount?: number;       // Amount in original currency
  isInternationalTransaction?: boolean;
  transactionSubType?: Transaction['transactionSubType'];
  suggestedCategory?: string;    // LLM's category suggestion
  cardHolder?: string;
}

// Due date item for display
export interface DueDateItem {
  statementId?: string;
  cardIssuer: string;
  cardLastFour: string;
  dueDate: Date | null;
  totalDue: number | null;
  minimumDue: number | null;
  daysUntilDue: number | null;
  isOverdue: boolean;
}

// Utilization result
export interface UtilizationResult {
  identityUnavailable?: boolean;
  perCard: Map<string, { issuer: string; lastFour: string; utilization: number | null; totalDue: number | null; creditLimit: number | null; reason?: string; dateEvidence: DateEvidence; ambiguous: boolean }>;
  aggregate: number | null;
  totalDue: number | null;
  totalLimit: number | null;
  eligibleCount: number;
  missingIds: string[];
}

// Card comparison data
export interface CardComparison {
  key: string;
  cardIssuer: string;
  cardLastFour: string;
  cardLabel: string;
  totalSpend: number;
  transactionCount: number;
  utilization: number | null;
  utilizationDate: DateEvidence;
  utilizationNote?: string;
  cashback: number;
  categoryBreakdown: Record<string, number>;
}

// Dimensional analysis types
export type GroupingDimension = 'category' | 'card' | 'amountRange' | 'country' | 'cardHolder';

export interface GroupedSpending {
  key: string;
  label: string;
  amount: number;
  percentage: number;
  transactionCount: number;
}

export interface AnalysisFilters {
  cards?: string[]; // Filter by card identifiers
  categories?: string[];
  dateRange?: { start: Date; end: Date };
  amountRange?: { min: number; max: number };
}

// Period comparison types
export interface PeriodComparison {
  period1: { label: string; start: Date; end: Date };
  period2: { label: string; start: Date; end: Date };
  metrics: ComparisonMetric[];
}

export interface ComparisonMetric {
  name: string;
  value1: number;
  value2: number;
  change: number;
  changePercent: number;
  direction: 'up' | 'down' | 'same';
}

// ─────────────────────────────────────────────────────────────
// Feature 3: Interest Calculator Types
// ─────────────────────────────────────────────────────────────

export type PayoffResult = {
  status: 'paid_off'; months: number; totalInterest: number; totalPaid: number;
} | {
  status: 'not_repaying' | 'horizon_exceeded' | 'invalid_input';
  months: null; totalInterest: null; totalPaid: null;
};

// ─────────────────────────────────────────────────────────────
// Feature 4: Payment Strategy Types
// ─────────────────────────────────────────────────────────────

export type PaymentStrategy = 'avalanche' | 'snowball';

// ─────────────────────────────────────────────────────────────
// Feature 5: Revolving Balance Detection Types
// ─────────────────────────────────────────────────────────────

export interface RevolvingBalanceStatus {
  identityKey?: string;
  cardIssuer: string;
  cardLastFour: string;
  /** Null means payment-to-bill attribution is unavailable, not no revolving debt. */
  isRevolving: boolean | null;
  paysMinimumOnly: boolean | null;
  paymentEvidence: PaymentEvidenceSummary;
  balanceIncreasing: boolean;
  averageBalance: number | null;
  balanceTrend: number | null;
  unknownAmountCount: number;
  undatedStatementCount: number;
  /** At least two distinct dates are needed to establish a chronological trend. */
  hasDatedTrend: boolean;
  consecutiveMonthsRevolving: number | null;
  riskLevel: 'none' | 'low' | 'medium' | 'high' | 'unassessed';
  warnings: string[];
}

export interface DebtTrapAnalysis {
  cards: RevolvingBalanceStatus[];
  overallRiskLevel: 'none' | 'low' | 'medium' | 'high' | 'critical' | 'unassessed';
  recommendations: string[];
}

// ─────────────────────────────────────────────────────────────
// Feature 6: Cashback Tracking Types
// ─────────────────────────────────────────────────────────────

export interface CashbackSummary {
  identityKey?: string;
  cardIssuer: string;
  cardLastFour: string;
  totalCashback: number | null;
  coverage: AmountCoverage;
  cashbackByPeriod: {
    period: string;
    cashback: number | null;
    coverage: AmountCoverage;
  }[];
}

export interface CashbackAnalysis {
  totalCashbackAllCards: number | null;
  coverage: AmountCoverage;
  byCard: CashbackSummary[];
}

// ─────────────────────────────────────────────────────────────
// Feature 7: Reward Points Tracking Types
// ─────────────────────────────────────────────────────────────

export interface RewardPointsSummary {
  identityKey?: string;
  cardIssuer: string;
  cardLastFour: string;
  currentBalance: number | null;
  totalEarned: number | null;
  totalRedeemed: number | null;
  totalExpired: number | null;
  earnedCoverage: AmountCoverage;
  redeemedCoverage: AmountCoverage;
  expiredCoverage: AmountCoverage;
  expiryKnown: boolean;
  reportedDetails?: ReportedRewardDetails;
  reportedStatementDate?: Date | null;
}

export interface RewardPointsAnalysis {
  identityUnavailable?: boolean;
  totalPointsAllCards: number | null;
  coverage: AmountCoverage;
  byCard: RewardPointsSummary[];
  expiringSoon: {
    cardIssuer: string;
    cardLastFour: string;
    points: number;
    expiryDate: Date;
  }[];
}

