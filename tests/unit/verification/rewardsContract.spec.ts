import { describe, expect, it } from 'vitest';
import { validateCCSummary, validateRewardsOutput } from '@/lib/verification/validationEngine';
import { mergeOutputs } from '@/lib/verification/mergeEngine';

describe('optional rewards runtime contract', () => {
  it.each([null, undefined, true, 123, 'rewards', [], {}, { rewards: [] }])('rejects an unsupported response shape: %j', value => {
    const result = validateRewardsOutput(value);
    expect(result.valid).toBe(false);
    expect(result.data).toBeNull();
    expect(result.errors.length).toBeGreaterThan(0);
  });
  it.each(['5', -1, true, {}, [], NaN, Infinity])('rejects invalid cashback: %j', cashback => {
    const result = validateRewardsOutput({ cashback });
    expect(result.valid).toBe(false);
    expect(result.data).toBeNull();
    expect(result.errors.join(';')).toContain('rewards.cashback');
  });
  for (const field of ['opening', 'earned', 'redeemed', 'closing']) {
    it.each(['5', true, {}, [], NaN, Infinity])(`checks rewardPoints.${field}: %j`, value => {
      const result = validateRewardsOutput({ rewardPoints: { [field]: value } });
      expect(result.valid).toBe(false);
      expect(result.data).toBeNull();
      expect(result.errors.join(';')).toContain(`rewards.rewardPoints.${field}`);
    });
  }
  it('retains printed points without inventing an adjustment or forcing the four-field equation', () => {
    const result = validateRewardsOutput({ cashback: 0, rewardPoints: { opening: 100, earned: 50, redeemed: 0, closing: 125 } });
    expect(result.valid).toBe(true);
    expect(result.data).toEqual({ cashback: 0, rewardPoints: { opening: 100, earned: 50, redeemed: 0, closing: 125 } });
  });
  it('keeps unknown fields unknown rather than converting them to zero', () => {
    expect(validateRewardsOutput({ cashback: null }).data).toEqual({ cashback: null, rewardPoints: null });
    expect(validateRewardsOutput({ rewardPoints: {} }).data).toEqual({ cashback: null,
      rewardPoints: { opening: null, earned: null, redeemed: null, closing: null } });
  });
});

describe('field-wise summary/rewards precedence', () => {
  const cases = [
    { summary: 10, dedicated: 20, expected: 20, conflict: true },
    { summary: 10, dedicated: 0, expected: 0, conflict: true },
    { summary: 0, dedicated: null, expected: 0, conflict: false },
    { summary: null, dedicated: 0, expected: 0, conflict: false },
    { summary: null, dedicated: null, expected: null, conflict: false },
    { summary: 10, dedicated: 10, expected: 10, conflict: false },
  ];
  for (const field of ['cashback', 'opening', 'earned', 'redeemed', 'closing']) {
    it.each(cases)(`${field}: summary=$summary dedicated=$dedicated gives $expected`, scenario => {
      const isCashback = field === 'cashback';
      const checked = validateCCSummary(isCashback ? { cashbackEarned: scenario.summary }
        : { rewardPoints: { [field]: scenario.summary } });
      if (!checked.valid || !checked.data) throw new Error('Expected valid summary fixture');
      const before = JSON.stringify(checked.data);
      const reward = validateRewardsOutput(isCashback ? { cashback: scenario.dedicated }
        : { rewardPoints: { [field]: scenario.dedicated } });
      if (!reward.valid || !reward.data) throw new Error('Expected valid rewards fixture');
      const merged = mergeOutputs('credit_card', checked.data, { transactions: [] }, reward.data, []);
      expect(merged.summary).toMatchObject(isCashback ? { cashbackEarned: scenario.expected }
        : { rewardPoints: { [field]: scenario.expected } });
      expect(merged.meta.warnings.some(warning => warning.startsWith('Rewards extraction: values differ'))).toBe(scenario.conflict);
      expect(JSON.stringify(checked.data)).toBe(before);
    });
  }
});
