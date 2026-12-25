import { describe, it, expect } from 'vitest';
import {
  buildMerchantKey,
  findMatchingMerchantRule,
  applyMerchantRuleDecision,
  getMerchantRuleInput,
  getMerchantRuleDecision,
  type MerchantRule,
} from '@/lib/categorization/merchantRules';
import { SourceType, TransactionType } from '@/types';
import { Category } from '@/models/Category';
import '@/lib/categorization/categories';

describe('buildMerchantKey', () => {
  it('preserves names, Unicode, significant digits and punctuation instead of substituting brands', () => {
    expect(buildMerchantKey('APPLETON HOTEL')).toBe('APPLETON HOTEL');
    expect(buildMerchantKey('SBUX')).toBe('SBUX');
    expect(buildMerchantKey('NEFT MC BOOKS')).toBe('NEFT MC BOOKS');
    expect(buildMerchantKey('Google Cloud')).not.toBe(buildMerchantKey('Google Workspace'));
    expect(buildMerchantKey('TARGET FITNESS')).toBe('TARGET FITNESS');
    expect(buildMerchantKey('  Café   北京 123456  ')).toBe('CAFÉ 北京 123456');
    expect(buildMerchantKey('Shop (North)')).not.toBe(buildMerchantKey('Shop (South)'));
    expect(buildMerchantKey('Cafe Example ABC')).not.toBe(buildMerchantKey('Cafe Example XYZ'));
    expect(buildMerchantKey('cafe  example')).toBe(buildMerchantKey('CAFE EXAMPLE'));
  });
  it('matches equivalent accents through learning and lookup without dropping accents', () => {
    const txn = { description: 'Fallback', merchant: '  Cafe\u0301  北京 ',
      type: TransactionType.Debit, sourceType: SourceType.Bank, category: makeCategory('dining') };
    const decision = getMerchantRuleDecision(txn);
    expect(decision?.merchantKey).toBe('CAFÉ 北京');
    const rule = applyMerchantRuleDecision(undefined, decision!, '2025-10-01');
    const lookup = (merchant: string) => findMatchingMerchantRule([rule], getMerchantRuleInput({ ...txn, merchant }));
    expect(lookup('Café 北京')).toBe(rule);
    expect(lookup('Cafe 北京')).toBeNull();
    expect(getMerchantRuleInput({ ...txn, merchant: '  ' }).merchantKey).toBe('FALLBACK');
    expect(getMerchantRuleDecision({ ...txn, merchant: '  ' })?.merchantKey).toBe('FALLBACK');
  });

  it('retains the complete identified merchant', () => {
    expect(buildMerchantKey('AMAZON INDIA PVT LTD')).toBe('AMAZON INDIA PVT LTD');
  });

  it('keeps order wording in food delivery names', () => {
    expect(buildMerchantKey('SWIGGY FOOD ORDER')).toBe('SWIGGY FOOD ORDER');
  });

  it('keeps punctuation in streaming service names', () => {
    expect(buildMerchantKey('NETFLIX.COM SUBSCRIPTION')).toBe('NETFLIX.COM SUBSCRIPTION');
  });

  it('does not reinterpret a description fallback as a known merchant', () => {
    expect(buildMerchantKey('UPI/AMAZON 123456')).toBe('UPI/AMAZON 123456');
  });

  it('returns __unknown__ for empty input', () => {
    expect(buildMerchantKey('')).toBe('__unknown__');
  });

  it('returns __unknown__ for null/undefined', () => {
    expect(buildMerchantKey(null)).toBe('__unknown__');
    expect(buildMerchantKey(undefined)).toBe('__unknown__');
  });

  it('handles generic unknown merchants', () => {
    expect(buildMerchantKey('XYZ UNKNOWN MERCHANT')).toBe('XYZ UNKNOWN MERCHANT');
  });

  it('does not silently erase date-like name components', () => {
    expect(buildMerchantKey('AMAZON 20/01/2024')).toBe('AMAZON 20/01/2024');
  });

  it('does not change an already supplied identity by parsing references again', () => {
    expect(buildMerchantKey('AMAZON Ref 123456')).toBe('AMAZON REF 123456');
  });

  it('retains significant numeric identity components', () => {
    expect(buildMerchantKey('AMAZON 1234567890')).toBe('AMAZON 1234567890');
  });

  it('retains parenthesized name components', () => {
    expect(buildMerchantKey('MERCHANT (NORTH) STORE')).toBe('MERCHANT (NORTH) STORE');
  });

  it('returns __unknown__ for whitespace-only input', () => {
    expect(buildMerchantKey('   ')).toBe('__unknown__');
  });
});

describe('findMatchingMerchantRule', () => {
  const bankDebit = { merchantKey: 'AMAZON', direction: 'debit', sourceType: SourceType.Bank } as const;
  const conflict = makeRule({ ...bankDebit, categoryVotes: { dining: 1, shopping: 1 },
    totalConfirmations: 2, status: 'ambiguous', activeCategoryId: undefined });

  it('does not revive a general rule when a bank debit has conflicting corrections', () => {
    const broad = makeRule({ direction: 'debit', totalConfirmations: 20 });
    for (const rules of [[conflict, broad], [broad, conflict]]) {
      expect(findMatchingMerchantRule(rules, bankDebit)).toBeNull();
      expect(findMatchingMerchantRule(rules, { ...bankDebit, sourceType: SourceType.CreditCard })).toBe(broad);
    }
  });

  it('blocks an equally specific conflict but honors a more specific confident rule', () => {
    const bySource = { ...conflict, direction: 'any' as const };
    const byType = makeRule({ direction: 'debit' });
    expect(findMatchingMerchantRule([byType, bySource], bankDebit)).toBeNull();
    const exact = makeRule(bankDebit);
    expect(findMatchingMerchantRule([bySource, exact], bankDebit)).toBe(exact);
  });

  it('never applies a stored placeholder for an unknown merchant', () => {
    const merchantKey = '__unknown__';
    expect(findMatchingMerchantRule([makeRule({ merchantKey })], { ...bankDebit, merchantKey })).toBeNull();
  });

  it('finds exact match', () => {
    const rules = [makeRule()];
    const result = findMatchingMerchantRule(rules, { merchantKey: 'AMAZON', direction: 'debit', sourceType: SourceType.Bank });
    expect(result?.activeCategoryId).toBe('shopping');
  });

  it('returns null when no match', () => {
    const rules = [makeRule()];
    const result = findMatchingMerchantRule(rules, { merchantKey: 'SWIGGY', direction: 'debit', sourceType: SourceType.Bank });
    expect(result).toBeNull();
  });

  it('returns null for ambiguous rules', () => {
    const rules = [conflict];
    const result = findMatchingMerchantRule(rules, { merchantKey: 'AMAZON', direction: 'debit', sourceType: SourceType.Bank });
    expect(result).toBeNull();
  });

  it('returns null for direction mismatch', () => {
    const rules = [makeRule({ direction: 'credit' })];
    const result = findMatchingMerchantRule(rules, { merchantKey: 'AMAZON', direction: 'debit', sourceType: 'any' });
    expect(result).toBeNull();
  });

  it('matches when rule direction is any', () => {
    const rules = [makeRule({ direction: 'any' })];
    const result = findMatchingMerchantRule(rules, { merchantKey: 'AMAZON', direction: 'debit', sourceType: 'any' });
    expect(result?.activeCategoryId).toBe('shopping');
  });

  it('returns null when sourceType mismatches (rule Bank, input CreditCard)', () => {
    const rules = [makeRule({ sourceType: SourceType.Bank })];
    const result = findMatchingMerchantRule(rules, { merchantKey: 'AMAZON', direction: 'debit', sourceType: SourceType.CreditCard });
    expect(result).toBeNull();
  });

  it('matches when rule sourceType is any regardless of input sourceType', () => {
    const rules = [makeRule({ sourceType: 'any' })];
    const result = findMatchingMerchantRule(rules, { merchantKey: 'AMAZON', direction: 'debit', sourceType: SourceType.CreditCard });
    expect(result?.activeCategoryId).toBe('shopping');
  });

  it('higher specificity wins when multiple rules match same merchantKey', () => {
    const anyRule = makeRule({
      direction: 'any',
      sourceType: 'any',
      activeCategoryId: 'other',
      lastConfirmedAt: '2024-01-01',
      totalConfirmations: 10,
    });
    const specificRule = makeRule({
      direction: 'debit',
      sourceType: SourceType.Bank,
      activeCategoryId: 'shopping',
      lastConfirmedAt: '2024-01-02',
      totalConfirmations: 5,
    });
    const result = findMatchingMerchantRule(
      [anyRule, specificRule],
      { merchantKey: 'AMAZON', direction: 'debit', sourceType: SourceType.Bank },
    );
    expect(result?.activeCategoryId).toBe('shopping');
  });

  it('returns null when tied candidates have conflicting activeCategoryIds', () => {
    const ruleA = makeRule({
      direction: 'debit',
      sourceType: 'any',
      activeCategoryId: 'shopping',
      totalConfirmations: 5,
      lastConfirmedAt: '2024-01-01',
    });
    const ruleB = makeRule({
      direction: 'any',
      sourceType: SourceType.Bank,
      activeCategoryId: 'travel',
      totalConfirmations: 5,
      lastConfirmedAt: '2024-01-01',
    });
    // Both have direction+sourceType specificity of 2+1=3, so they tie.
    const result = findMatchingMerchantRule(
      [ruleA, ruleB],
      { merchantKey: 'AMAZON', direction: 'debit', sourceType: SourceType.Bank },
    );
    expect(result).toBeNull();
  });

  it('breaks tie by totalConfirmations when specificity is equal', () => {
    const fewerConfirms = makeRule({
      direction: 'any',
      sourceType: 'any',
      activeCategoryId: 'shopping',
      totalConfirmations: 3,
      lastConfirmedAt: '2024-01-02',
    });
    const moreConfirms = makeRule({
      merchantKey: 'AMAZON',
      direction: 'any',
      sourceType: 'any',
      activeCategoryId: 'shopping',
      totalConfirmations: 10,
      lastConfirmedAt: '2024-01-01',
    });
    const result = findMatchingMerchantRule(
      [fewerConfirms, moreConfirms],
      { merchantKey: 'AMAZON', direction: 'debit', sourceType: SourceType.Bank },
    );
    expect(result?.totalConfirmations).toBe(10);
  });

  it('breaks tie by lastConfirmedAt when specificity and totalConfirmations are equal', () => {
    const older = makeRule({
      direction: 'any',
      sourceType: 'any',
      activeCategoryId: 'shopping',
      totalConfirmations: 5,
      lastConfirmedAt: '2024-01-01',
    });
    const newer = makeRule({
      merchantKey: 'AMAZON',
      direction: 'any',
      sourceType: 'any',
      activeCategoryId: 'shopping',
      totalConfirmations: 5,
      lastConfirmedAt: '2024-06-01',
    });
    const result = findMatchingMerchantRule(
      [older, newer],
      { merchantKey: 'AMAZON', direction: 'debit', sourceType: SourceType.Bank },
    );
    expect(result?.lastConfirmedAt).toBe('2024-06-01');
  });

  it('returns best when tied candidates agree on activeCategoryId', () => {
    const ruleA = makeRule({
      direction: 'debit',
      sourceType: 'any',
      activeCategoryId: 'shopping',
      totalConfirmations: 5,
      lastConfirmedAt: '2024-01-01',
    });
    const ruleB = makeRule({
      direction: 'any',
      sourceType: SourceType.Bank,
      activeCategoryId: 'shopping',
      totalConfirmations: 5,
      lastConfirmedAt: '2024-01-02',
    });
    const result = findMatchingMerchantRule(
      [ruleA, ruleB],
      { merchantKey: 'AMAZON', direction: 'debit', sourceType: SourceType.Bank },
    );
    expect(result).not.toBeNull();
    expect(result?.activeCategoryId).toBe('shopping');
  });
});

describe('applyMerchantRuleDecision', () => {
  it('creates new rule with confident status', () => {
    const result = applyMerchantRuleDecision(
      undefined,
      { merchantKey: 'AMAZON', categoryId: 'shopping', direction: 'debit', sourceType: SourceType.Bank, sampleDescription: 'AMAZON PURCHASE' },
      '2024-01-01'
    );
    expect(result.status).toBe('confident');
    expect(result.activeCategoryId).toBe('shopping');
    expect(result.totalConfirmations).toBe(1);
  });

  it('adds vote to existing rule', () => {
    const existing = makeRule({ categoryVotes: { shopping: 2 }, totalConfirmations: 2 });
    const result = applyMerchantRuleDecision(
      existing,
      { merchantKey: 'AMAZON', categoryId: 'shopping', direction: 'debit', sourceType: SourceType.Bank, sampleDescription: 'AMAZON PURCHASE' },
      '2024-01-02'
    );
    expect(result.categoryVotes.shopping).toBe(3);
    expect(result.totalConfirmations).toBe(3);
  });

  it('remains ambiguous with a one-vote lead', () => {
    const existing = makeRule({
      categoryVotes: { shopping: 2, travel: 2 },
      activeCategoryId: undefined,
      status: 'ambiguous',
      totalConfirmations: 4,
    });
    const result = applyMerchantRuleDecision(
      existing,
      { merchantKey: 'AMAZON', categoryId: 'shopping', direction: 'debit', sourceType: SourceType.Bank, sampleDescription: 'AMAZON PURCHASE' },
      '2024-01-02'
    );
    // shopping=3, travel=2 → lead of 1, need lead of 2 → ambiguous
    expect(result.status).toBe('ambiguous');
    expect(result.activeCategoryId).toBeUndefined();
  });

  it('resolves to confident with lead', () => {
    const existing = makeRule({
      categoryVotes: { shopping: 4, travel: 1 },
      activeCategoryId: 'shopping',
      status: 'confident',
      totalConfirmations: 5,
    });
    const result = applyMerchantRuleDecision(
      existing,
      { merchantKey: 'AMAZON', categoryId: 'shopping', direction: 'debit', sourceType: SourceType.Bank, sampleDescription: 'AMAZON PURCHASE' },
      '2024-01-02'
    );
    expect(result.status).toBe('confident');
    expect(result.activeCategoryId).toBe('shopping');
    expect(result.categoryVotes.shopping).toBe(5);
  });

  it('repairs an inconsistent ambiguous flag when only one category has votes', () => {
    // Existing rule has votes only for one category but was previously ambiguous.
    const existing = makeRule({
      categoryVotes: { shopping: 2 },
      activeCategoryId: undefined,
      status: 'ambiguous',
      totalConfirmations: 2,
    });
    const result = applyMerchantRuleDecision(
      existing,
      { merchantKey: 'AMAZON', categoryId: 'shopping', direction: 'debit', sourceType: SourceType.Bank, sampleDescription: 'AMAZON PURCHASE' },
      '2024-01-02'
    );
    // shopping=3 is now the only category with votes → single-category
    expect(result.status).toBe('confident');
    expect(result.activeCategoryId).toBe('shopping');
    expect(result.statusReason).toBe('single-category');
  });

  it('dominance-restored sets runnerUpCategoryId and statusReason', () => {
    const existing = makeRule({
      categoryVotes: { shopping: 3, travel: 2 },
      activeCategoryId: undefined,
      status: 'ambiguous',
      totalConfirmations: 5,
    });
    const result = applyMerchantRuleDecision(
      existing,
      { merchantKey: 'AMAZON', categoryId: 'shopping', direction: 'debit', sourceType: SourceType.Bank, sampleDescription: 'AMAZON PURCHASE' },
      '2024-01-02'
    );
    // A 4–2 vote restores confidence exactly at the required lead.
    expect(result.status).toBe('confident');
    expect(result.activeCategoryId).toBe('shopping');
    expect(result.runnerUpCategoryId).toBe('travel');
    expect(result.statusReason).toBe('dominance-restored');
  });

  it('filters zero-count categories from votes before resolving', () => {
    const existing = makeRule({
      categoryVotes: { shopping: 0, travel: 3 },
      activeCategoryId: 'travel',
      totalConfirmations: 3,
    });
    const result = applyMerchantRuleDecision(
      existing,
      { merchantKey: 'AMAZON', categoryId: 'groceries', direction: 'debit', sourceType: SourceType.Bank, sampleDescription: 'AMAZON PURCHASE' },
      '2024-01-02'
    );
    // shopping=0 filtered out, travel=3, groceries=1 → travel leads by 2, travel(3)>=MIN(3)
    expect(result.status).toBe('confident');
    expect(result.activeCategoryId).toBe('travel');
    expect(result.categoryVotes.shopping).toBe(0);
    expect(result.categoryVotes.groceries).toBe(1);
  });

  it('reports the runner-up when a tied vote gains a one-vote lead', () => {
    const existing = makeRule({
      categoryVotes: { shopping: 3, dining: 3 },
      activeCategoryId: undefined,
      status: 'ambiguous',
      totalConfirmations: 6,
    });
    const result = applyMerchantRuleDecision(
      existing,
      { merchantKey: 'AMAZON', categoryId: 'shopping', direction: 'debit', sourceType: SourceType.Bank, sampleDescription: 'AMAZON PURCHASE' },
      '2024-01-02'
    );
    // shopping=4, dining=3 → lead=1 < MIN_LEAD(2) → ambiguous
    expect(result.status).toBe('ambiguous');
    expect(result.runnerUpCategoryId).toBe('dining');
  });

  it('counts the first positive vote after zero counts', () => {
    const existing = makeRule({
      categoryVotes: { shopping: 0, dining: 0 },
      activeCategoryId: undefined,
      status: 'ambiguous',
      totalConfirmations: 0,
    });
    const result = applyMerchantRuleDecision(
      existing,
      { merchantKey: 'AMAZON', categoryId: 'shopping', direction: 'debit', sourceType: SourceType.Bank, sampleDescription: 'AMAZON PURCHASE' },
      '2024-01-02'
    );
    // shopping=1, dining=0 → shopping is top, dining filtered → single-category → confident
    expect(result.status).toBe('confident');
    expect(result.activeCategoryId).toBe('shopping');
  });

  it('allows a deliberate Other choice on a new rule', () => {
    const result = applyMerchantRuleDecision(
      undefined,
      { merchantKey: 'TEST', categoryId: 'other', direction: 'debit', sourceType: SourceType.Bank, sampleDescription: 'TEST' },
      '2024-01-01'
    );
    // No existing rule → creates new rule with one category vote → single-category → confident
    expect(result.status).toBe('confident');
    expect(result.activeCategoryId).toBe('other');
  });
});

function makeCategory(id: string): Category {
  return Category.fromId(id)!;
}

function makeRule(overrides: Partial<MerchantRule> = {}): MerchantRule {
  const category = overrides.activeCategoryId ?? 'shopping';
  const count = overrides.totalConfirmations ?? 5;
  return {
    merchantKey: 'AMAZON', direction: 'any', sourceType: 'any',
    categoryVotes: { [category]: count }, activeCategoryId: category,
    status: 'confident', lastConfirmedCategoryId: category, lastConfirmedAt: '2024-01-01',
    sampleDescription: 'AMAZON PURCHASE', totalConfirmations: count, ...overrides,
  };
}

// ── getMerchantRuleInput ───────────────────────────────────────────────────

describe('getMerchantRuleInput', () => {
  it('builds input from transaction with merchant', () => {
    const input = getMerchantRuleInput({
      description: 'AMAZON PURCHASE',
      merchant: 'AMAZON',
      type: TransactionType.Debit,
      sourceType: SourceType.Bank,
    });
    expect(input.merchantKey).toBe('AMAZON');
    expect(input.direction).toBe(TransactionType.Debit);
    expect(input.sourceType).toBe(SourceType.Bank);
  });

  it('falls back to description when no merchant', () => {
    const input = getMerchantRuleInput({
      description: 'SWIGGY ORDER',
      merchant: undefined,
      type: TransactionType.Debit,
      sourceType: SourceType.Bank,
    });
    expect(input.merchantKey).toBe('SWIGGY ORDER');
  });

  it('defaults sourceType to any when undefined', () => {
    const input = getMerchantRuleInput({
      description: 'AMAZON',
      merchant: 'AMAZON',
      type: TransactionType.Credit,
      sourceType: undefined,
    });
    expect(input.sourceType).toBe('any');
  });
});

// ── getMerchantRuleDecision ────────────────────────────────────────────────

describe('getMerchantRuleDecision', () => {
  it('builds decision from categorized transaction', () => {
    const cat = Category.fromId('shopping')!;
    const decision = getMerchantRuleDecision({
      description: 'AMAZON PURCHASE',
      merchant: 'AMAZON',
      type: TransactionType.Debit,
      sourceType: SourceType.Bank,
      category: cat,
    });
    expect(decision).not.toBeNull();
    expect(decision!.categoryId).toBe('shopping');
    expect(decision!.sampleDescription).toBe('AMAZON PURCHASE');
  });

  it('does not learn a rule for an empty merchant and empty description', () => {
    const result = getMerchantRuleDecision({
      description: '   ',
      merchant: '   ',
      type: TransactionType.Debit,
      sourceType: SourceType.Bank,
      category: makeCategory('other'),
    });
    expect(result).toBeNull();
  });

  it('falls back to description when merchant is undefined', () => {
    const result = getMerchantRuleDecision({
      description: 'AMAZON INDIA',
      merchant: undefined,
      type: TransactionType.Debit,
      sourceType: SourceType.Bank,
      category: makeCategory('shopping'),
    });
    expect(result).not.toBeNull();
    expect(result!.merchantKey).toBe('AMAZON INDIA');
  });

  it('defaults sourceType to "any" when undefined', () => {
    const result = getMerchantRuleDecision({
      description: 'NETFLIX',
      merchant: 'NETFLIX',
      type: TransactionType.Debit,
      sourceType: undefined,
      category: makeCategory('entertainment'),
    });
    expect(result).not.toBeNull();
    expect(result!.sourceType).toBe('any');
  });

  it('preserves raw description in sampleDescription', () => {
    const result = getMerchantRuleDecision({
      description: 'NETFLIX SUBSCRIPTION PAYMENT',
      merchant: 'NETFLIX',
      type: TransactionType.Debit,
      sourceType: SourceType.Bank,
      category: makeCategory('entertainment'),
    });
    expect(result).not.toBeNull();
    expect(result!.sampleDescription).toBe('NETFLIX SUBSCRIPTION PAYMENT');
  });
});
