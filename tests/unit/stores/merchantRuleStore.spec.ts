import { describe, it, expect, beforeEach, vi } from 'vitest';

import { type MerchantRule, type MerchantRuleDecision, type MerchantRuleMatchInput } from '@/lib/categorization/merchantRules';
import { SourceType } from '@/models';

import { useMerchantRuleStore } from '@/lib/store/merchantRuleStore';
import * as debug from '@/lib/utils/debug';

beforeEach(() => {
  useMerchantRuleStore.setState({ rules: [] });
});

function makeRule(merchantKey: string, overrides: Partial<MerchantRule> = {}): MerchantRule {
  return {
    merchantKey,
    direction: 'debit',
    sourceType: SourceType.Bank,
    categoryVotes: { groceries: 3 },
    activeCategoryId: 'groceries',
    status: 'confident',
    lastConfirmedAt: '2024-01-15T00:00:00.000Z',
    sampleDescription: `Sample for ${merchantKey}`,
    totalConfirmations: 3,
    ...overrides,
  };
}

function makeDecision(merchantKey: string, categoryId = 'groceries'): MerchantRuleDecision {
  return {
    merchantKey,
    categoryId,
    direction: 'debit',
    sourceType: SourceType.Bank,
    sampleDescription: `Payment to ${merchantKey}`,
  };
}

describe('merchantRuleStore', () => {
  describe('getRule', () => {
    it('finds a matching confident rule', () => {
      const rule = makeRule('AMAZON');
      useMerchantRuleStore.setState({ rules: [rule] });

      const input: MerchantRuleMatchInput = { merchantKey: 'AMAZON', direction: 'debit', sourceType: SourceType.Bank };
      const result = useMerchantRuleStore.getState().getRule(input);

      expect(result).toBeDefined();
      expect(result!.activeCategoryId).toBe('groceries');
    });

    it('returns undefined when no match found', () => {
      const rule = makeRule('AMAZON');
      useMerchantRuleStore.setState({ rules: [rule] });

      const result = useMerchantRuleStore.getState().getRule({
        merchantKey: 'UNKNOWN',
        direction: 'debit',
        sourceType: SourceType.Bank,
      });
      expect(result).toBeUndefined();
    });
  });

  describe('upsertRule', () => {
    it.each([false, true])('distinguishes create and update while gating merchant details (detailed logging: %s)', (detailed) => {
      const merchantKey = 'EXAMPLE MERCHANT';
      const origin = { file: 'lib/store/merchantRuleStore.ts', method: 'upsertRule' };
      const consoleOrigin = '[lib/store/merchantRuleStore.ts:upsertRule]';
      vi.stubEnv('DEBUG_LOGGING', 'false');
      vi.stubEnv('SENSITIVE_DEBUG_LOGGING', String(detailed));
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const routine = vi.spyOn(debug, 'debugLog');

      try {
        const { upsertRule } = useMerchantRuleStore.getState();
        upsertRule(makeDecision(merchantKey));
        upsertRule(makeDecision(merchantKey));

        expect(routine.mock.calls.filter(([source]) => source && typeof source === 'object' &&
          'file' in source && source.file === origin.file)).toEqual([
          [origin, 'Merchant rule created', { status: 'confident' }],
          [origin, 'Merchant rule updated', { status: 'confident', totalConfirmations: 2 }],
        ]);
        expect(log.mock.calls.filter(([source, message]) =>
          source === consoleOrigin && message === 'Merchant rule details')).toEqual(detailed ? [
          [consoleOrigin, 'Merchant rule details', { operation: 'create', merchantKey, activeCategoryId: 'groceries' }],
          [consoleOrigin, 'Merchant rule details', { operation: 'update', merchantKey, activeCategoryId: 'groceries' }],
        ] : []);
        if (!detailed) expect(JSON.stringify(log.mock.calls)).not.toContain(merchantKey);
      } finally {
        routine.mockRestore();
        log.mockRestore();
        vi.unstubAllEnvs();
      }
    });

    it('creates new rule for unknown merchant', () => {
      useMerchantRuleStore.getState().upsertRule(makeDecision('FLIPKART'));

      expect(useMerchantRuleStore.getState().rules).toHaveLength(1);
      expect(useMerchantRuleStore.getState().rules[0].merchantKey).toBe('FLIPKART');
      expect(useMerchantRuleStore.getState().rules[0].activeCategoryId).toBe('groceries');
      expect(useMerchantRuleStore.getState().rules[0].totalConfirmations).toBe(1);
    });

    it('updates existing rule when merchant matches', () => {
      const existing = makeRule('AMAZON');
      useMerchantRuleStore.setState({ rules: [existing] });

      useMerchantRuleStore.getState().upsertRule(makeDecision('AMAZON'));

      expect(useMerchantRuleStore.getState().rules).toHaveLength(1);
      expect(useMerchantRuleStore.getState().rules[0].totalConfirmations).toBe(4);
    });

    it('sorts rules by lastConfirmedAt descending', () => {
      const old = makeRule('OLD', { lastConfirmedAt: '2024-01-01T00:00:00.000Z' });
      useMerchantRuleStore.setState({ rules: [old] });

      useMerchantRuleStore.getState().upsertRule(makeDecision('NEW'));

      const rules = useMerchantRuleStore.getState().rules;
      // NEW was just upserted, so its lastConfirmedAt is now — should be first
      expect(rules[0].merchantKey).toBe('NEW');
    });

    it('trims rules to 1000 max', () => {
      const manyRules = Array.from({ length: 1000 }, (_, i) =>
        makeRule(`RULE_${String(i).padStart(4, '0')}`, {
          lastConfirmedAt: new Date(2024, 0, 1).toISOString(),
        }),
      );
      useMerchantRuleStore.setState({ rules: manyRules });

      useMerchantRuleStore.getState().upsertRule(makeDecision('NEWEST'));
      expect(useMerchantRuleStore.getState().rules.length).toBeLessThanOrEqual(1000);
    });
  });

  describe('listRules', () => {
    it('returns all rules', () => {
      const rules = [makeRule('A'), makeRule('B')];
      useMerchantRuleStore.setState({ rules });
      expect(useMerchantRuleStore.getState().listRules()).toEqual(rules);
    });

    it('returns empty array when no rules', () => {
      expect(useMerchantRuleStore.getState().listRules()).toEqual([]);
    });
  });

  describe('merchant identity upgrade', () => {
    it.each([0, 1])('resets version %i once and retains fresh corrections', async version => {
      const oldRule = version === 0
        ? { merchantKey: 'APPLE', categoryId: 'dining', confirmations: 3, direction: 'debit',
            sourceType: 'bank', sampleDescription: 'APPLETON HOTEL', lastConfirmedAt: '2025-01-01' }
        : makeRule('APPLE', { sampleDescription: 'APPLETON HOTEL' });
      const key = 'merchant-rule-storage';
      localStorage.setItem(key, JSON.stringify({ version, state: { rules: [oldRule] } }));
      await useMerchantRuleStore.persist.rehydrate();
      expect(useMerchantRuleStore.getState().rules).toEqual([]);
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ version: 2, state: { rules: [] } });
      useMerchantRuleStore.getState().upsertRule(makeDecision('APPLETON HOTEL', 'dining'));
      await useMerchantRuleStore.persist.rehydrate();
      expect(useMerchantRuleStore.getState().rules).toMatchObject([
        { merchantKey: 'APPLETON HOTEL', activeCategoryId: 'dining', totalConfirmations: 1 },
      ]);
    });

    it('restores valid current rules without null entries and tolerates a missing collection', async () => {
      const valid = makeRule('VALID');
      for (const rules of [null, [null, valid, null]]) {
        localStorage.setItem('merchant-rule-storage', JSON.stringify({ version: 2, state: { rules } }));
        await useMerchantRuleStore.persist.rehydrate();
        expect(useMerchantRuleStore.getState().rules).toEqual(rules ? [valid] : []);
      }
    });

    it('keeps a tie and one-vote lead unresolved, then restores confidence at three to one', async () => {
      const input = makeDecision('MARKET', 'shopping');
      const vote = (category: string) => useMerchantRuleStore.getState().upsertRule(makeDecision('MARKET', category));
      vote('shopping');
      vote('dining');
      expect(useMerchantRuleStore.getState().getRule(input)).toBeUndefined();
      expect(useMerchantRuleStore.getState().rules[0]).toMatchObject({
        status: 'ambiguous', runnerUpCategoryId: 'shopping', categoryVotes: { dining: 1, shopping: 1 },
      });
      vote('shopping');
      await useMerchantRuleStore.persist.rehydrate();
      expect(useMerchantRuleStore.getState().getRule(input)).toBeUndefined();
      vote('shopping');
      await useMerchantRuleStore.persist.rehydrate();
      expect(useMerchantRuleStore.getState().getRule(input)).toMatchObject({
        activeCategoryId: 'shopping', categoryVotes: { shopping: 3, dining: 1 },
        statusReason: 'dominance-restored', totalConfirmations: 4,
      });
    });
  });

  describe('sortAndTrimRules trim boundary', () => {
    it('exactly 1000 rules are kept when 1001 exist after upsert', () => {
      // Create 1000 rules with one-minute intervals so sort is deterministic
      const manyRules: MerchantRule[] = Array.from({ length: 1000 }, (_, i) =>
        makeRule(`RULE_${String(i).padStart(4, '0')}`, {
          lastConfirmedAt: new Date(Date.UTC(2024, 0, 1, 0, i)).toISOString(),
        }),
      );
      useMerchantRuleStore.setState({ rules: manyRules });

      // Adding one more via upsert triggers sortAndTrimRules
      useMerchantRuleStore.getState().upsertRule(makeDecision('EXTRA_RULE'));

      const rules = useMerchantRuleStore.getState().rules;
      expect(rules).toHaveLength(1000);

      // The newest rule (EXTRA_RULE) should be present (it has the most recent lastConfirmedAt)
      const extra = rules.find(r => r.merchantKey === 'EXTRA_RULE');
      expect(extra).toBeDefined();

      // The oldest rule (RULE_0000 with date 2024-01-01) should have been trimmed
      // since all other rules have later timestamps
      const oldest = rules.find(r => r.merchantKey === 'RULE_0000');
      expect(oldest).toBeUndefined();
    });
  });
});
