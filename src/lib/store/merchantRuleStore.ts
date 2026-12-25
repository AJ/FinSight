import { create } from "zustand";
import { persist } from "zustand/middleware";
import { debugLog, debugSensitive } from "@/lib/utils/debug";
import {
  applyMerchantRuleDecision,
  findMatchingMerchantRule,
  MerchantRule,
  MerchantRuleDecision,
  MerchantRuleMatchInput,
} from "@/lib/categorization/merchantRules";

const MAX_MERCHANT_RULES = 1000;
const MERCHANT_RULE_STORE_VERSION = 2;

interface MerchantRuleStoreState {
  rules: MerchantRule[];
  getRule: (input: MerchantRuleMatchInput) => MerchantRule | undefined;
  upsertRule: (decision: MerchantRuleDecision) => void;
  upsertRules: (decisions: MerchantRuleDecision[]) => void;
  listRules: () => MerchantRule[];
  clearAll: () => void;
}

function sortAndTrimRules(rules: MerchantRule[]): MerchantRule[] {
  return [...rules]
    .sort((a, b) => b.lastConfirmedAt.localeCompare(a.lastConfirmedAt))
    .slice(0, MAX_MERCHANT_RULES);
}

export const useMerchantRuleStore = create<MerchantRuleStoreState>()(
  persist(
    (set, get) => ({
      rules: [],
      getRule: (input) => findMatchingMerchantRule(get().rules, input) ?? undefined,
      upsertRule: (decision) => get().upsertRules([decision]),
      upsertRules: (decisions) => {
        const previous = get().rules;
        let rules = previous;
        for (const decision of decisions) {
          const now = new Date().toISOString();
          const matchIndex = rules.findIndex(
            (rule) =>
              rule.merchantKey === decision.merchantKey &&
              rule.direction === decision.direction &&
              rule.sourceType === decision.sourceType,
          );

          const isNew = matchIndex === -1;
          const updatedRule = applyMerchantRuleDecision(isNew ? undefined : rules[matchIndex], decision, now);
          const origin = { file: 'lib/store/merchantRuleStore.ts', method: 'upsertRule' };
          const status = updatedRule.status;
          debugLog(origin, isNew ? 'Merchant rule created' : 'Merchant rule updated',
            isNew ? { status } : { status, totalConfirmations: updatedRule.totalConfirmations });
          debugSensitive(origin, 'Merchant rule details', {
            operation: isNew ? 'create' : 'update',
            merchantKey: updatedRule.merchantKey,
            activeCategoryId: updatedRule.activeCategoryId,
          });

          const updatedRules = [...rules];
          if (isNew) updatedRules.unshift(updatedRule);
          else updatedRules[matchIndex] = updatedRule;
          rules = sortAndTrimRules(updatedRules);
        }
        if (rules === previous) return;
        try {
          set({ rules });
        } catch (error) {
          // Restore the in-memory votes even if storage still rejects the write.
          try { set({ rules: previous }); } catch { /* Keep the original failure. */ }
          throw error;
        }
      },
      listRules: () => get().rules,

      clearAll: () => set({ rules: [] }),
    }),
    {
      name: "merchant-rule-storage",
      version: MERCHANT_RULE_STORE_VERSION,
      partialize: ({ rules }) => ({ rules }),
      // Versions 0 and 1 shortened names and could combine unrelated merchants.
      // The last sample cannot identify which merchant each old vote came from.
      migrate: (_, version) => {
        if (version > MERCHANT_RULE_STORE_VERSION) throw new Error('Unsupported merchant rule version');
        return { rules: [] };
      },
      merge: (persisted, current) => {
        const saved = persisted as Partial<Pick<MerchantRuleStoreState, 'rules'>> | undefined;
        const rules = Array.isArray(saved?.rules) ? saved.rules.filter(Boolean) : [];
        return { ...current, rules: sortAndTrimRules(rules) };
      },
    },
  ),
);
