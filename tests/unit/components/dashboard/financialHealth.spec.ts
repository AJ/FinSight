import { describe, it, expect } from 'vitest';
import {
  calculateSavingsTrend,
  calculateSavingsRate,
  calculateFinancialHealthScore,
  getScoreLabel,
  buildHealthMetrics,
  computeMonthlyFinancials,
} from '@/components/dashboard/financialHealth';
import type { HealthScoreInputs } from '@/components/dashboard/financialHealth';
import { makeTransaction, makeCategory } from '@tests/unit/factories';

function makeInputs(overrides: Partial<HealthScoreInputs> = {}): HealthScoreInputs {
  return {
    savingsRate: 20,
    hasBankData: true,
    hasCCData: false,
    ...overrides,
  };
}

describe('calculateSavingsTrend', () => {
  it('computes percentage change when previous savings nonzero', () => {
    expect(calculateSavingsTrend(3000, 2000)).toBe(50);
    expect(calculateSavingsTrend(1000, 2000)).toBe(-50);
  });

  it('returns 100 when previous is 0 and recent is positive', () => {
    expect(calculateSavingsTrend(500, 0)).toBe(100);
  });

  it('returns -100 when previous is 0 and recent is negative', () => {
    expect(calculateSavingsTrend(-300, 0)).toBe(-100);
  });

  it('returns 0 when both are zero', () => {
    expect(calculateSavingsTrend(0, 0)).toBe(0);
  });

  it('handles negative previous savings', () => {
    const result = calculateSavingsTrend(1000, -500);
    expect(result).toBe(((1000 - (-500)) / 500) * 100);
  });
});

describe('calculateSavingsRate', () => {
  it('computes rate as percentage of income', () => {
    expect(calculateSavingsRate(3000, 10000)).toBe(30);
  });

  it('returns -100 when income is 0 and savings negative', () => {
    expect(calculateSavingsRate(-500, 0)).toBe(-100);
  });

  it('returns 0 when income is 0 and savings non-negative', () => {
    expect(calculateSavingsRate(0, 0)).toBe(0);
    expect(calculateSavingsRate(100, 0)).toBe(0);
  });
});

describe('calculateFinancialHealthScore', () => {
  describe('savings rate factor', () => {
    it('scores 100 for savingsRate >= 30', () => {
      const result = calculateFinancialHealthScore(makeInputs({ savingsRate: 30, hasBankData: true, hasCCData: false }));
      // Only savings available: weight 40/40, score = (100*40)/40 = 100
      expect(result.score).toBe(100);
    });

    it('scores 80 for savingsRate >= 20', () => {
      const result = calculateFinancialHealthScore(makeInputs({ savingsRate: 20, hasBankData: true, hasCCData: false }));
      expect(result.score).toBe(80);
    });

    it('scores 60 for savingsRate >= 10', () => {
      const result = calculateFinancialHealthScore(makeInputs({ savingsRate: 10, hasBankData: true, hasCCData: false }));
      expect(result.score).toBe(60);
    });

    it('scores 40 for savingsRate >= 0', () => {
      const result = calculateFinancialHealthScore(makeInputs({ savingsRate: 0, hasBankData: true, hasCCData: false }));
      expect(result.score).toBe(40);
    });

    it.each([-10, -5])('scores 20 at a savings rate of %i percent', savingsRate => {
      const result = calculateFinancialHealthScore(makeInputs({ savingsRate }));
      expect(result.score).toBe(20);
    });

    it('scores 0 for savingsRate < -10', () => {
      const result = calculateFinancialHealthScore(makeInputs({ savingsRate: -20, hasBankData: true, hasCCData: false }));
      expect(result.score).toBe(0);
    });
  });

  describe('credit utilization factor', () => {
    it('scores 100 for utilization <= 10%', () => {
      const result = calculateFinancialHealthScore(makeInputs({
        savingsRate: 20, hasBankData: true, hasCCData: true,
        utilizationPercent: 10,
      }));
      // The utilization factor remains valid, but unknown payments cannot be
      // redistributed into a seemingly improved overall score.
      expect(result.factors.find(f => f.name === 'Credit Utilization')?.score).toBe(100);
      expect(result.score).toBeNull();
    });

    it('scores 85 for utilization <= 30%', () => {
      const result = calculateFinancialHealthScore(makeInputs({
        savingsRate: 20, hasBankData: true, hasCCData: true,
        utilizationPercent: 30,
      }));
      // Known utilization is retained independently of missing payment evidence.
      expect(result.factors.find(f => f.name === 'Credit Utilization')?.score).toBe(85);
      expect(result.score).toBeNull();
    });

    it('scores 60 for utilization <= 50%', () => {
      const result = calculateFinancialHealthScore(makeInputs({
        savingsRate: 20, hasBankData: true, hasCCData: true,
        utilizationPercent: 50,
      }));
      // Known utilization is retained independently of missing payment evidence.
      expect(result.factors.find(f => f.name === 'Credit Utilization')?.score).toBe(60);
      expect(result.score).toBeNull();
    });

    it('scores 35 for utilization <= 70%', () => {
      const result = calculateFinancialHealthScore(makeInputs({
        savingsRate: 20, hasBankData: true, hasCCData: true,
        utilizationPercent: 70,
      }));
      // Known utilization is retained independently of missing payment evidence.
      expect(result.factors.find(f => f.name === 'Credit Utilization')?.score).toBe(35);
      expect(result.score).toBeNull();
    });

    it('scores 10 for utilization > 70%', () => {
      const result = calculateFinancialHealthScore(makeInputs({
        savingsRate: 20, hasBankData: true, hasCCData: true,
        utilizationPercent: 80,
      }));
      // Known utilization is retained independently of missing payment evidence.
      expect(result.factors.find(f => f.name === 'Credit Utilization')?.score).toBe(10);
      expect(result.score).toBeNull();
    });
  });

  describe('net position factor', () => {
    it('scores 100 for positive balance >= 20% income', () => {
      const result = calculateFinancialHealthScore(makeInputs({
        savingsRate: 20, hasBankData: true, hasCCData: false,
        netPosition: 50000, monthlyIncome: 100000,
      }));
      // Savings: 80 (w40), NetPos: 100 (w20) → (3200+2000)/60 ≈ 86.7 → 87
      expect(result.score).toBe(87);
    });

    it('scores 70 for positive balance < 20% income', () => {
      const result = calculateFinancialHealthScore(makeInputs({
        savingsRate: 20, hasBankData: true, hasCCData: false,
        netPosition: 5000, monthlyIncome: 100000,
      }));
      // Savings: 80 (w40), NetPos: 70 (w20) → (3200+1400)/60 ≈ 76.7 → 77
      expect(result.score).toBe(77);
    });

    it('scores 40 for negative balance <= 20% income', () => {
      const result = calculateFinancialHealthScore(makeInputs({
        savingsRate: 20, hasBankData: true, hasCCData: false,
        netPosition: -5000, monthlyIncome: 100000,
      }));
      // Savings: 80 (w40), NetPos: 40 (w20) → (3200+800)/60 ≈ 66.7 → 67
      expect(result.score).toBe(67);
    });

    it('scores 10 for negative balance > 20% income', () => {
      const result = calculateFinancialHealthScore(makeInputs({
        savingsRate: 20, hasBankData: true, hasCCData: false,
        netPosition: -50000, monthlyIncome: 100000,
      }));
      // Savings: 80 (w40), NetPos: 10 (w20) → (3200+200)/60 ≈ 56.7 → 57
      expect(result.score).toBe(57);
    });
  });

  describe('payment behavior factor', () => {
    it.each([
      {}, { fullPayRate: 1 }, { onTimeRate: 1 },
    ])('unknown payment factors %j neither improve nor penalize a headline score', payment => {
      const inputs = makeInputs({ hasCCData: true, utilizationPercent: 5,
        netPosition: 50000, monthlyIncome: 100000, ...payment });
      const result = calculateFinancialHealthScore(inputs);
      expect(result.score).toBeNull();
      expect(result.isPartial).toBe(true);
      expect(result.factors.find(f => f.name === 'Payment Behavior')?.available).toBe(false);
      expect(buildHealthMetrics(inputs).map(metric => metric.label)).not.toContain('Payments');
    });

    it('does not turn wholly unknown card factors into a zero health score', () => {
      expect(calculateFinancialHealthScore(makeInputs({ hasBankData: false, hasCCData: true })))
        .toMatchObject({ score: null, coverage: 0, isPartial: true });
      expect(getScoreLabel(null)).toBe('Not available');
    });
    it('scores 100 for full pay rate 1.0 and on-time rate 1.0', () => {
      const result = calculateFinancialHealthScore(makeInputs({
        savingsRate: 20, hasBankData: true, hasCCData: true,
        utilizationPercent: 20,
        fullPayRate: 1.0, onTimeRate: 1.0,
        netPosition: 30000, monthlyIncome: 100000,
      }));
      // All 4 factors: Savings 80*40 + Util 85*25 + NetPos 100*20 + Pay 100*15
      // = 3200 + 2125 + 2000 + 1500 = 8825 / 100 = 88
      expect(result.score).toBe(88);
    });

    it('scores 0 for full pay rate 0 and on-time rate 0', () => {
      const result = calculateFinancialHealthScore(makeInputs({
        savingsRate: 20, hasBankData: true, hasCCData: true,
        utilizationPercent: 20,
        fullPayRate: 0, onTimeRate: 0,
        netPosition: 30000, monthlyIncome: 100000,
      }));
      // Savings 80*40 + Util 85*25 + NetPos 100*20 + Pay 0*15
      // = 3200 + 2125 + 2000 + 0 = 7325 / 100 = 73
      expect(result.score).toBe(73);
    });
  });

  describe('weight redistribution', () => {
    it('bank-only: redistributes CC weights to savings + net position', () => {
      const result = calculateFinancialHealthScore(makeInputs({
        savingsRate: 30, hasBankData: true, hasCCData: false,
        netPosition: 50000, monthlyIncome: 100000,
      }));
      // Only savings (100) and net position (100) available
      // Total weight = 40 + 20 = 60
      // Score = (100*40 + 100*20) / 60 = 6000/60 = 100
      expect(result.score).toBe(100);
      expect(result.coverage).toBeCloseTo(0.6, 1);
    });

    it('CC-only: isPartial flag is true', () => {
      const result = calculateFinancialHealthScore({
        savingsRate: 0,
        hasBankData: false,
        hasCCData: true,
        utilizationPercent: 30,
        fullPayRate: 1.0,
        onTimeRate: 1.0,
      });
      // Only util (85, w25) and pay (100, w15) = 40% coverage
      expect(result.isPartial).toBe(true);
      expect(result.coverage).toBeCloseTo(0.4, 1);
    });

    it('no data: returns score 0', () => {
      const result = calculateFinancialHealthScore({
        savingsRate: 0,
        hasBankData: false,
        hasCCData: false,
      });
      expect(result.score).toBe(0);
      expect(result.coverage).toBe(0);
    });
  });

  describe('score clamping', () => {
    it('clamps to 100 maximum', () => {
      const result = calculateFinancialHealthScore(makeInputs({
        savingsRate: 50, hasBankData: true, hasCCData: true,
        utilizationPercent: 5,
        netPosition: 50000, monthlyIncome: 100000,
        fullPayRate: 1.0, onTimeRate: 1.0,
      }));
      expect(result.score).toBe(100);
    });

    it('rounds the lowest combined factor score from 4.5 to 5', () => {
      const result = calculateFinancialHealthScore(makeInputs({
        savingsRate: -50, hasBankData: true, hasCCData: true,
        utilizationPercent: 90,
        netPosition: -50000, monthlyIncome: 100000,
        fullPayRate: 0, onTimeRate: 0,
      }));
      // Savings 0, Util 10, NetPos 10, Pay 0 → (0+250+200+0)/100 = 4.5 → 5
      expect(result.score).toBe(5);
    });
  });
});

describe('getScoreLabel', () => {
  it('returns Excellent for >= 80', () => {
    expect(getScoreLabel(80)).toBe('Excellent');
    expect(getScoreLabel(95)).toBe('Excellent');
  });

  it('returns Good for >= 65', () => {
    expect(getScoreLabel(65)).toBe('Good');
    expect(getScoreLabel(79)).toBe('Good');
  });

  it('returns Fair for >= 45', () => {
    expect(getScoreLabel(45)).toBe('Fair');
    expect(getScoreLabel(64)).toBe('Fair');
  });

  it('returns Needs Work for < 45', () => {
    expect(getScoreLabel(44)).toBe('Needs Work');
    expect(getScoreLabel(0)).toBe('Needs Work');
  });
});

describe('buildHealthMetrics', () => {
  it('shows 4 metrics when all data available', () => {
    const metrics = buildHealthMetrics(makeInputs({
      savingsRate: 20, hasBankData: true, hasCCData: true,
      utilizationPercent: 30,
      netPosition: 50000, monthlyIncome: 100000,
      fullPayRate: 0.8, onTimeRate: 1.0,
    }));
    expect(metrics).toHaveLength(4);
    expect(metrics.map(m => m.label)).toEqual(['Savings', 'Utilization', 'Net Position', 'Payments']);
  });

  it('shows 2 metrics for bank-only data', () => {
    const metrics = buildHealthMetrics(makeInputs({
      savingsRate: 20, hasBankData: true, hasCCData: false,
      netPosition: 50000, monthlyIncome: 100000,
    }));
    expect(metrics).toHaveLength(2);
    expect(metrics.map(m => m.label)).toEqual(['Savings', 'Net Position']);
  });

  it.each([
    [25, 'Excellent', 'good'],
    [15, 'Good', 'warning'],
    [5, 'Low', 'bad'],
    [-5, 'Overspent', 'bad'],
  ] as const)('shows the savings label and colour at %i percent', (savingsRate, status, statusType) => {
    const metrics = buildHealthMetrics(makeInputs({ savingsRate }));
    expect(metrics.find(m => m.label === 'Savings')).toMatchObject({ status, statusType });
  });

  it.each([
    [5, 'Excellent', 'good'],
    [30, 'Good', 'good'],
    [50, 'OK', 'warning'],
    [75, 'High', 'bad'],
  ] as const)('shows the utilization label and colour at %i percent', (utilizationPercent, status, statusType) => {
    const metrics = buildHealthMetrics(makeInputs({ hasCCData: true, utilizationPercent }));
    expect(metrics.find(m => m.label === 'Utilization')).toMatchObject({ status, statusType });
  });

  it('shows Net Position status correctly', () => {
    const bankInputs = { netPosition: undefined as number | undefined, monthlyIncome: undefined as number | undefined };
    expect(buildHealthMetrics(makeInputs({ ...bankInputs, netPosition: 50000, monthlyIncome: 100000 })).find(m => m.label === 'Net Position')?.status).toBe('Strong');
    expect(buildHealthMetrics(makeInputs({ ...bankInputs, netPosition: 5000, monthlyIncome: 100000 })).find(m => m.label === 'Net Position')?.status).toBe('Positive');
    expect(buildHealthMetrics(makeInputs({ ...bankInputs, netPosition: -5000, monthlyIncome: 100000 })).find(m => m.label === 'Net Position')?.status).toBe('Negative');
  });

  it('clamps savings value to 0 for progress bar when negative', () => {
    const metrics = buildHealthMetrics(makeInputs({ savingsRate: -10 }));
    expect(metrics[0].value).toBe(0);
  });
});

describe('computeMonthlyFinancials', () => {
  it('receives corrected bank-flow inputs without changing health-score weights', () => {
    const rows = [
      ['credit', 'income', 'income', 1000], ['debit', 'purchase', 'shopping', 300],
      ['debit', 'withdrawal', 'cash_withdrawal', 500], ['debit', 'interest', 'interest', 30],
      ['debit', 'investment', 'investment', 400], ['debit', 'debt', 'cc_bill_payment', 200],
      ['credit', 'refund', 'shopping', 100], ['credit', 'rewards', 'cashback', 20],
    ] as const;
    const transactions = rows.map(([type, transactionSubType, category, amount]) => makeTransaction({
      type, transactionSubType, category: makeCategory(category), amount, date: '2025-03-15',
    }));
    const result = computeMonthlyFinancials(transactions, 0, false);
    expect(result.hasData).toBe(true);
    if (!result.hasData) throw new Error('Expected bank financial inputs');
    expect(result.totalSavings).toBe(-310);
    expect(result.totalIncome).toBe(1000);
    expect(result.totalExpenses).toBe(1430);
    expect(result.totalInvestments).toBe(400);
    expect(result.totalDebtPayments).toBe(200);
  });

  it('returns hasData false for empty transactions', () => {
    const result = computeMonthlyFinancials([], 0, false);
    expect(result).toEqual({ hasData: false });
  });

  it('returns hasData false when all dates are invalid', () => {
    const result = computeMonthlyFinancials([
      makeTransaction({ amount: 100, type: 'credit', category: makeCategory('income', false) }).cloneWith({ date: 'invalid' }),
    ], 0, false);
    expect(result).toEqual({ hasData: false });
  });

  it('computes single-month financials with no previous month', () => {
    const result = computeMonthlyFinancials([
      makeTransaction({ date: '2025-03-10', amount: 5000, type: 'credit', category: makeCategory('income', false) }),
      makeTransaction({ date: '2025-03-15', amount: 2000, type: 'debit', category: makeCategory('food', true) }),
      makeTransaction({ date: '2025-03-20', amount: 1500, type: 'debit', category: makeCategory('food', true) }),
    ], 0, false);

    expect(result.hasData).toBe(true);
    if (!result.hasData) return;
    expect(result.totalIncome).toBe(5000);
    expect(result.totalExpenses).toBe(3500);
    expect(result.totalSavings).toBe(1500);
    expect(result.savingsRate).toBe(30);
    expect(result.savingsTrend).toBe(100); // prev month = 0, recent > 0
    expect(result.projectedAnnualSavings).toBe(18000); // 1500/month * 12
    expect(result.monthDisplay).toBe('Mar 2025');
    expect(result.isNegativeSavings).toBe(false);
  });

  it('computes trend correctly across two months', () => {
    const result = computeMonthlyFinancials([
      makeTransaction({ date: '2025-03-10', amount: 5000, type: 'credit', category: makeCategory('income', false) }),
      makeTransaction({ date: '2025-03-15', amount: 2000, type: 'debit', category: makeCategory('food', true) }),
      makeTransaction({ date: '2025-02-10', amount: 4000, type: 'credit', category: makeCategory('income', false) }),
      makeTransaction({ date: '2025-02-15', amount: 1000, type: 'debit', category: makeCategory('food', true) }),
    ], 0, false);

    expect(result.hasData).toBe(true);
    if (!result.hasData) return;
    expect(result.totalSavings).toBe(6000);
    expect(result.totalIncome).toBe(9000);
    expect(result.savingsTrend).toBe(0);
  });

  it('handles negative savings (overspending)', () => {
    const result = computeMonthlyFinancials([
      makeTransaction({ date: '2025-03-10', amount: 2000, type: 'credit', category: makeCategory('income', false) }),
      makeTransaction({ date: '2025-03-15', amount: 3000, type: 'debit', category: makeCategory('food', true) }),
    ], 0.5, true);

    expect(result.hasData).toBe(true);
    if (!result.hasData) return;
    expect(result.totalSavings).toBe(-1000);
    expect(result.isNegativeSavings).toBe(true);
    expect(result.savingsRate).toBe(-50);
  });

  it('lowers the overall score as utilization rises with identical, complete payment history', () => {
    const transactions = [
      makeTransaction({ date: '2025-03-10', amount: 5000, type: 'credit', transactionSubType: 'income', category: makeCategory('income') }),
    ];
    // Savings, net position and payments each score 100. Utilization weighs 25%.
    const scoreAt = (utilization: number) =>
      computeMonthlyFinancials(transactions, utilization, true, 5000, 1, 1);
    expect(scoreAt(0.2)).toMatchObject({ hasData: true, coveragePercent: 100, score: 96 });
    expect(scoreAt(0.8)).toMatchObject({ hasData: true, coveragePercent: 100, score: 78 });
  });

  it('retains utilization metrics without reweighting unknown payments into a score', () => {
    const lowUtil = computeMonthlyFinancials([
      makeTransaction({ date: '2025-03-10', amount: 5000, type: 'credit', category: makeCategory('income', false) }),
    ], 0.2, true);
    const highUtil = computeMonthlyFinancials([
      makeTransaction({ date: '2025-03-10', amount: 5000, type: 'credit', category: makeCategory('income', false) }),
    ], 0.8, true);

    expect(lowUtil.hasData).toBe(true);
    expect(highUtil.hasData).toBe(true);
    if (!lowUtil.hasData || !highUtil.hasData) return;
    expect(lowUtil.score).toBeNull();
    expect(highUtil.score).toBeNull();
    expect(lowUtil.metrics.find(m => m.label === 'Utilization')?.status).toBe('Good');
    expect(highUtil.metrics.find(m => m.label === 'Utilization')?.status).toBe('High');
  });

  it('includes isPartial and coveragePercent in result', () => {
    const result = computeMonthlyFinancials([
      makeTransaction({ date: '2025-03-10', amount: 5000, type: 'credit', category: makeCategory('income', false) }),
    ], 0, false);

    expect(result.hasData).toBe(true);
    if (!result.hasData) return;
    expect(result).toHaveProperty('isPartial');
    expect(result).toHaveProperty('coveragePercent');
    // Bank-only, no CC, and netPosition not passed: only the savings factor (w40) is available.
    // Utilization/Payments need CC data; Net Position needs the caller to pass the snapshot.
    // Coverage = 40/100 = 40% → partial (< 50%).
    expect(result.isPartial).toBe(true);
  });

  it('computes all-time totals across multiple months', () => {
    const result = computeMonthlyFinancials([
      makeTransaction({ date: '2025-01-10', amount: 10000, type: 'credit', category: makeCategory('income', false) }),
      makeTransaction({ date: '2025-03-10', amount: 5000, type: 'credit', category: makeCategory('income', false) }),
      makeTransaction({ date: '2025-02-10', amount: 7000, type: 'credit', category: makeCategory('income', false) }),
    ], 0, false);

    expect(result.hasData).toBe(true);
    if (!result.hasData) return;
    expect(result.totalIncome).toBe(22000);
    expect(result.monthDisplay).toBe('Jan 2025 – Mar 2025');
  });

  it('includes all expected fields in result', () => {
    const result = computeMonthlyFinancials([
      makeTransaction({ date: '2025-03-10', amount: 5000, type: 'credit', category: makeCategory('income', false) }),
    ], 0, false);

    expect(result.hasData).toBe(true);
    if (!result.hasData) return;
    expect(result).toHaveProperty('totalIncome');
    expect(result).toHaveProperty('totalExpenses');
    expect(result).toHaveProperty('totalSavings');
    expect(result).toHaveProperty('savingsRate');
    expect(result).toHaveProperty('savingsTrend');
    expect(result).toHaveProperty('score');
    expect(result).toHaveProperty('scoreLabel');
    expect(result).toHaveProperty('metrics');
    expect(result).toHaveProperty('projectedAnnualSavings');
    expect(result).toHaveProperty('monthDisplay');
    expect(result).toHaveProperty('isNegativeSavings');
    expect(result).toHaveProperty('isPartial');
    expect(result).toHaveProperty('coveragePercent');
  });

  it('excludes invalid-date transactions from totals and projection', () => {
    const result = computeMonthlyFinancials([
      makeTransaction({ date: '2025-03-10', amount: 5000, type: 'credit', category: makeCategory('income', false) }),
      makeTransaction({ date: '2025-03-15', amount: 2000, type: 'debit', category: makeCategory('food', true) }),
      makeTransaction({ amount: 100000, type: 'credit', category: makeCategory('income', false) }).cloneWith({ date: 'invalid' }),
    ], 0, false);

    expect(result.hasData).toBe(true);
    if (!result.hasData) return;
    expect(result.totalIncome).toBe(5000);
    expect(result.totalExpenses).toBe(2000);
    expect(result.totalSavings).toBe(3000);
    expect(result.projectedAnnualSavings).toBe(3000 * 12);
  });

  it('integrates CC payment behavior into score', () => {
    const goodPayer = computeMonthlyFinancials([
      makeTransaction({ date: '2025-03-10', amount: 5000, type: 'credit', category: makeCategory('income', false) }),
    ], 0.2, true, 5000, 1.0, 1.0);

    const badPayer = computeMonthlyFinancials([
      makeTransaction({ date: '2025-03-10', amount: 5000, type: 'credit', category: makeCategory('income', false) }),
    ], 0.2, true, 5000, 0.0, 0.0);

    expect(goodPayer.hasData).toBe(true);
    expect(badPayer.hasData).toBe(true);
    if (!goodPayer.hasData || !badPayer.hasData) return;
    if (goodPayer.score === null || badPayer.score === null) throw new Error('Complete payment factors must permit scoring');
    expect(goodPayer.score).toBeGreaterThan(badPayer.score);
  });

  it('is not partial when both bank and CC data present', () => {
    const result = computeMonthlyFinancials([
      makeTransaction({ date: '2025-03-10', amount: 5000, type: 'credit', category: makeCategory('income', false) }),
    ], 0.2, true, 5000, 0.8, 0.9);

    expect(result.hasData).toBe(true);
    if (!result.hasData) return;
    expect(result.isPartial).toBe(false);
    expect(result.coveragePercent).toBe(100);
  });
});

describe('computeMonthlyFinancials — Net Position (D2: a stock, not flow − stock)', () => {
  it('REGRESSION: passes netPosition through as the snapshot, not NCF minus ccOutstanding', () => {
    // One bank income of 5000, no expenses → NCF = +5000. Pass netPosition = -1000.
    // OLD bug: the factor was totalSavings(5000) − ccOutstanding(-1000) = +6000 → 'Strong'.
    // FIXED:   netPosition (-1000) is passed through unchanged → 'Negative'.
    const result = computeMonthlyFinancials([
      makeTransaction({ date: '2025-03-10', amount: 5000, type: 'credit', category: makeCategory('income', false) }),
    ], 0.2, true, -1000, 0.8, 0.9);

    expect(result.hasData).toBe(true);
    if (!result.hasData) return;
    const tb = result.metrics.find((m) => m.label === 'Net Position');
    expect(tb).toBeDefined();
    expect(tb!.status).toBe('Negative');
    expect(tb!.statusType).toBe('bad');
  });
});
