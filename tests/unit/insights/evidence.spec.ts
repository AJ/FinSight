import { describe, expect, it } from 'vitest';
import { buildInsightEvidence } from '@/lib/insights/evidence';
import { buildEvidencePrompt, parseEvidenceResponse } from '@/lib/insights/evidencePrompt';
import { makeCategory, makeTransaction } from '@tests/unit/factories';
import { SourceType, type BudgetPeriod } from '@/types';

const today = new Date(2026, 9, 12, 12);
const budget = (month: string, amount: number | null, allocations: BudgetPeriod['allocations'] = []): BudgetPeriod => ({
  month, income: amount, allocations, hiddenCategories: [], createdAt: '', updatedAt: '',
});

describe('Insights response validation', () => {
  const evidence = buildInsightEvidence({ scope: 'all', today, currencyCode: 'INR',
    transactions: ['2026-08-05', '2026-09-05'].map((date, i) => makeTransaction({ date,
      amount: 100 + i, merchant: 'Market', category: makeCategory('groceries'), transactionSubType: 'purchase' })),
    budgets: { '2026-09': budget('2026-09', 500) } })!;
  const first = { title: 'Groceries', description: 'The largest category.', severity: 'info',
    type: 'category_trend', category: 'groceries', evidenceIds: ['category-groceries'] };

  it.each(['```json\n%s\n```', '```\n%s\n```', 'Result follows. %s Done.'])('reads a wrapped reply %s', wrapper => {
    const json = JSON.stringify({ insights: [first] });
    expect(parseEvidenceResponse(wrapper.replace('%s', json), evidence)).toEqual({
      insights: [{ ...first, id: 'insight-' + evidence.identity + '-0' }], rejected: 0,
    });
  });

  it.each(['null', '[]', '{}', '{"insights":{}}'])('rejects a missing or malformed list in %s', text => {
    expect(() => parseEvidenceResponse(text, evidence)).toThrow(/insights array/);
  });

  it('accepts five supported findings in order and counts malformed or excess entries separately', () => {
    const supported = [first,
      { type: 'merchant_insight', title: 'Market', description: 'Two purchases.', severity: 'info', evidenceIds: ['merchant-1'] },
      { type: 'period_comparison', title: 'September', description: 'Spending rose.', severity: 'warning', evidenceIds: ['period-change'] },
      { type: 'budget_alert', title: 'Budget', description: 'Within budget.', severity: 'positive', evidenceIds: ['budget-overall'] },
      { type: 'anomaly', title: 'Largest purchase', description: 'At Market.', severity: 'info', evidenceIds: ['purchase-1'] },
    ];
    const invalid = [null, 2, { ...first, title: ' ' }, { ...first, description: undefined },
      { ...first, severity: 'danger' }, { ...first, evidenceIds: [] }, { ...first, evidenceIds: undefined },
      { ...first, evidenceIds: ['category-groceries', 'unknown'] }, { ...first, category: 'dining' }];
    const result = parseEvidenceResponse(JSON.stringify({ insights: [...invalid, ...supported, first] }), evidence);
    expect(result.insights).toHaveLength(5);
    expect(result.insights).toMatchObject(supported.map((entry, i) => ({ ...entry, id: 'insight-' + evidence.identity + '-' + i })));
    expect(result.rejected).toBe(invalid.length + 1);
  });
});

describe('calculated Insights evidence', () => {
  it('has no findings to send without saved transactions', () => {
    expect(buildInsightEvidence({ transactions: [], budgets: {}, scope: 'all', currencyCode: 'INR', today })).toBeNull();
  });

  it('ranks purchases and categories independently and includes smaller categories in the denominator', () => {
    const date = '2026-09-12';
    const purchases = ['shopping', 'dining', 'groceries', 'transportation', 'entertainment', 'other']
      .map((id, i) => makeTransaction({ id, date, merchant: 'Shop ' + id, amount: 10 * (i + 1),
        transactionSubType: 'purchase', category: makeCategory(id) }));
    const transactions = [...purchases,
      makeTransaction({ date, amount: 900, transactionSubType: 'self_transfer',
        sourceType: SourceType.Bank, category: makeCategory('transfer') }),
      makeTransaction({ date, amount: 800, transactionSubType: 'debt',
        sourceType: SourceType.Bank, category: makeCategory('cc_bill_payment') }),
      makeTransaction({ date, amount: 800, type: 'credit', transactionSubType: 'debt',
        sourceType: SourceType.CreditCard, category: makeCategory('cc_bill_payment') }),
      makeTransaction({ date, amount: 3000, type: 'credit', transactionSubType: 'income',
        sourceType: SourceType.Bank, category: makeCategory('income') }),
    ];
    const { findings } = buildInsightEvidence({ transactions, budgets: {}, scope: 'all', currencyCode: 'INR', today })!;
    expect(findings.filter(f => f.family === 'merchant').map(f => f.label)).toEqual([
      'Shop other', 'Shop entertainment', 'Shop transportation', 'Shop groceries', 'Shop dining',
    ]);
    expect(findings.filter(f => f.family === 'purchase').map(f => f.facts[0])).toEqual([
      'Purchase amount: 60.00', 'Purchase amount: 50.00', 'Purchase amount: 40.00',
    ]);
    expect(findings.filter(f => f.category).map(f => f.category)).toEqual([
      'other', 'entertainment', 'transportation', 'groceries', 'dining',
    ]);
    expect(findings.find(f => f.id === 'category-other')?.facts).toContain('Share of all positive category totals: 28.6%');
    expect(findings.find(f => f.id === 'category-food')?.facts).toContain(
      'Positive dining and grocery totals: 50.00 of 210.00 across all positive categories (23.8%)');
  });

  it('groups merchant spelling variants, samples the largest purchases and keeps distinct long descriptions', () => {
    const prefix = 'Local neighbourhood market branch number ';
    const transactions = [
      ...[10, 40, 20, 30].map((amount, i) => makeTransaction({ amount, merchant: i ? 'Market X' : ' MARKET   x ',
        description: 'Card purchase ' + i, date: '2026-09-0' + (i + 1), transactionSubType: 'purchase' })),
      ...['one', 'two'].map(branch => makeTransaction({ amount: 5, description: prefix + branch,
        merchant: ' ', date: '2026-09-03', transactionSubType: 'purchase' })),
    ];
    const { findings } = buildInsightEvidence({ transactions, budgets: {}, scope: 'all', currencyCode: 'INR', today })!;
    const merchants = findings.filter(f => f.family === 'merchant');
    expect(merchants.map(f => f.label)).toEqual(['MARKET   x', prefix + 'one', prefix + 'two']);
    expect(merchants[0].facts).toContain('Gross purchases: 100.00 across 4 purchase rows');
    expect(merchants[0].facts).toContain('Sampled 3 of 4 purchases; merchant key: MARKET X');
    expect(merchants[0].facts).toContain('Largest sampled purchases: 2026-09-02 40.00; 2026-09-04 30.00; 2026-09-03 20.00');
  });

  it('separates earnings, borrowing and cashback from spending on the active path', () => {
    const transactions = [
      makeTransaction({ id: 'salary', date: '2026-09-01', amount: 10000, type: 'credit',
        sourceType: SourceType.Bank, transactionSubType: 'income', category: makeCategory('income') }),
      makeTransaction({ id: 'loan', date: '2026-09-02', amount: 5000, type: 'credit',
        sourceType: SourceType.Bank, transactionSubType: 'debt', category: makeCategory('loans') }),
      makeTransaction({ id: 'bank-cashback', date: '2026-09-03', amount: 50, type: 'credit',
        sourceType: SourceType.Bank, transactionSubType: 'rewards', category: makeCategory('cashback') }),
      makeTransaction({ id: 'purchase', date: '2026-09-04', amount: 1000,
        sourceType: SourceType.CreditCard, transactionSubType: 'purchase', category: makeCategory('groceries') }),
      makeTransaction({ id: 'refund', date: '2026-09-05', amount: 200, type: 'credit',
        sourceType: SourceType.CreditCard, transactionSubType: 'refund', category: makeCategory('groceries') }),
      makeTransaction({ id: 'card-cashback', date: '2026-09-06', amount: 30, type: 'credit',
        sourceType: SourceType.CreditCard, transactionSubType: 'rewards', category: makeCategory('cashback') }),
    ];
    const evidence = buildInsightEvidence({ transactions, budgets: {}, scope: 'all', currencyCode: 'INR', today })!;
    const facts = evidence.findings.find(finding => finding.id === 'spending-total')!.facts;
    expect(facts).toContain('Gross spending: 1000.00');
    expect(facts).toContain('Category refunds: 200.00');
    expect(facts).toContain('Card cashback deduction: 30.00');
    expect(facts).toContain('Net spending: 770.00');
    expect(facts).toContain('Identified earnings: 10000.00 INR');
    expect(facts).toContain('Borrowing received: 5000.00 INR');
    expect(facts).toContain('Bank cashback received: 50.00 INR');
    expect(buildEvidencePrompt(evidence)).toContain('Net spending: 770.00');
  });

  it('uses the dashboard full recorded span but compares its latest month with the prior calendar month', () => {
    const transactions = [
      makeTransaction({ id: 'old', date: '2026-01-05', amount: 100, category: makeCategory('shopping') }),
      makeTransaction({ id: 'aug', date: '2026-08-11', amount: 200, category: makeCategory('groceries') }),
      makeTransaction({ id: 'sep', date: '2026-09-09', amount: 300, category: makeCategory('groceries') }),
    ];
    const evidence = buildInsightEvidence({ transactions, budgets: {}, scope: 'all',
      currencyCode: 'INR', today })!;
    expect([evidence.start, evidence.end]).toEqual(['2026-01-05', '2026-09-09']);
    const comparison = evidence.findings.find(finding => finding.id === 'period-change')!;
    expect([comparison.start, comparison.end]).toEqual(['2026-09-01', '2026-09-30']);
    expect(comparison.facts).toContain('Previous window: 2026-08-01 to 2026-08-31');
    expect(comparison.facts).toContain('Net change: 100.00');
    expect(comparison.facts.join(' ')).not.toContain('2026-01-05 to');
  });

  it('keeps card spending separate while using the global budget and matching bank spending', () => {
    const transactions = [
      makeTransaction({ id: 'card', date: '2026-09-10', amount: 600, sourceType: SourceType.CreditCard,
        category: makeCategory('groceries'), transactionSubType: 'purchase' }),
      makeTransaction({ id: 'bank', date: '2026-09-11', amount: 300, sourceType: SourceType.Bank,
        category: makeCategory('transportation'), transactionSubType: 'purchase' }),
      makeTransaction({ id: 'cashback', date: '2026-09-12', amount: 50, type: 'credit',
        sourceType: SourceType.CreditCard, transactionSubType: 'rewards', category: makeCategory('cashback') }),
    ];
    const evidence = buildInsightEvidence({ transactions, budgets: {
      '2026-09': budget('2026-09', 1000, [{ categoryId: 'groceries', amount: 500 }]),
    }, scope: 'credit_card', currencyCode: 'INR', today, endingMonth: new Date(2026, 8, 1), months: 1 })!;
    const spending = evidence.findings.find(finding => finding.id === 'spending-total')!;
    expect(spending.facts).toContain('Net spending: 550.00');
    const global = evidence.findings.find(finding => finding.id === 'budget-overall')!;
    expect(global.scope).toBe('overall_budget');
    expect(global.facts).toContain('Budget activity in matching dates: 900.00');
    expect(global.facts).toContain('Card spending within that activity: 600.00');
    expect(global.facts).toContain('Overall remaining: 100.00');
    expect(global.facts).toContain('Budget total not distributed to category allocations: 500.00');
    expect(global.facts).toContain('Recorded budget activity in categories without an allocation: 300.00');
    expect(buildEvidencePrompt(evidence)).not.toContain('By Day of Week');
    expect(buildEvidencePrompt(evidence)).not.toContain('"display"');
  });

  it('does not count a refund as another merchant purchase or infer each purchase from a merchant total', () => {
    const transactions = [
      makeTransaction({ id: 'p1', date: '2026-09-03', amount: 100, merchant: 'Market X', transactionSubType: 'purchase' }),
      makeTransaction({ id: 'p2', date: '2026-09-04', amount: 300, merchant: 'Market X', transactionSubType: 'purchase' }),
      makeTransaction({ id: 'r1', date: '2026-09-05', amount: 50, merchant: 'Market X',
        type: 'credit', transactionSubType: 'refund' }),
    ];
    const evidence = buildInsightEvidence({ transactions, budgets: {}, scope: 'all', currencyCode: 'INR', today })!;
    const merchant = evidence.findings.find(finding => finding.family === 'merchant')!;
    expect(merchant.facts).toContain('Gross purchases: 400.00 across 2 purchase rows');
    expect(merchant.facts).toContain('Assigned refunds: 50.00; net: 350.00');
    expect(merchant.facts).toContain('Sampled 2 of 2 purchases; merchant key: MARKET X');
  });

  it('requires valid references and permits a valid empty response', () => {
    const evidence = buildInsightEvidence({ transactions: [makeTransaction({ date: '2026-09-03' })],
      budgets: {}, scope: 'all', currencyCode: 'INR', today })!;
    const response = parseEvidenceResponse(JSON.stringify({ insights: [
      { type: 'category_trend', title: 'Recorded spend', description: 'A finding.',
        severity: 'info', evidenceIds: ['spending-total'] },
      { type: 'day_pattern', title: 'Monday habit', description: 'Unsupported.',
        severity: 'info', evidenceIds: ['spending-total'] },
    ] }), evidence);
    expect(response.insights).toHaveLength(1);
    expect(response.rejected).toBe(1);
    expect(() => parseEvidenceResponse('{"insights":[{"type":"day_pattern","title":"a","description":"b","severity":"info","evidenceIds":["spending-total"]}]}', evidence)).toThrow(/without valid supporting evidence/);
    expect(parseEvidenceResponse('{"insights":[]}', evidence).insights).toEqual([]);
  });

  it('changes result identity when a saved classification changes', () => {
    const transaction = makeTransaction({ id: 'row', date: '2026-09-03', category: makeCategory('other') });
    const input = { transactions: [transaction], budgets: {}, scope: 'all' as const, currencyCode: 'INR', today };
    const before = buildInsightEvidence(input)!.identity;
    transaction.category = makeCategory('groceries');
    expect(buildInsightEvidence(input)!.identity).not.toBe(before);
  });

  it('keeps category allocations even when the saved monthly total is unavailable', () => {
    const transactions = [
      makeTransaction({ id: 'jan', date: '2026-01-08', amount: 400,
        sourceType: SourceType.CreditCard, category: makeCategory('groceries') }),
      makeTransaction({ id: 'feb', date: '2026-02-08', amount: 100,
        sourceType: SourceType.CreditCard, category: makeCategory('groceries') }),
      makeTransaction({ id: 'mar', date: '2026-03-08', amount: 200,
        sourceType: SourceType.CreditCard, category: makeCategory('groceries') }),
    ];
    const evidence = buildInsightEvidence({ transactions, budgets: {
      '2026-01': budget('2026-01', null, [{ categoryId: 'groceries', amount: 300 }]),
      '2026-03': budget('2026-03', 1000, [{ categoryId: 'groceries', amount: 500 }]),
    }, scope: 'credit_card', currencyCode: 'INR', today,
    endingMonth: new Date(2026, 2, 1), months: 3 })!;
    const overall = evidence.findings.find(finding => finding.id === 'budget-overall')!;
    expect(overall.facts).toContain('Budget activity in matching dates: 200.00');
    expect(overall.facts[0]).toContain('saved months with unavailable total: 1; months without saved budgets: 1');
    expect(overall.facts.join(' ')).toContain('2026-02 no saved budget');
    const category = evidence.findings.find(finding => finding.id === 'budget-category-groceries')!;
    expect(category.facts).toContain('Saved allocations in matching months: 800.00');
    expect(category.facts).toContain('Category budget activity in exactly those dates: 600.00');
    expect(category.facts.join(' ')).toContain('2026-01 allocation 300.00, activity 400.00, remaining -100.00');
    expect(category.facts.join(' ')).not.toContain('2026-02 allocation');
  });

  it('identifies individual purchases without implying all purchases at a merchant have that size', () => {
    const transactions = [
      makeTransaction({ id: 'p1', date: '2026-09-03', amount: 100,
        merchant: 'Market X', transactionSubType: 'purchase' }),
      makeTransaction({ id: 'p2', date: '2026-09-04', amount: 300,
        merchant: 'Market X', transactionSubType: 'purchase' }),
      makeTransaction({ id: 'fee', date: '2026-09-05', amount: 800,
        merchant: 'Fees', transactionSubType: 'charge' }),
    ];
    const evidence = buildInsightEvidence({ transactions, budgets: {}, scope: 'all', currencyCode: 'INR', today })!;
    const events = evidence.findings.filter(finding => finding.family === 'purchase');
    expect(events.map(finding => finding.facts[0])).toEqual(['Purchase amount: 300.00', 'Purchase amount: 100.00']);
    expect(events[0].start).toBe('2026-09-04');
  });

  it('permits a typed primary reference plus a second supporting finding', () => {
    const rows = [
      makeTransaction({ id: 'a', date: '2026-08-03', amount: 30, category: makeCategory('groceries') }),
      makeTransaction({ id: 'b', date: '2026-09-03', amount: 50, category: makeCategory('groceries') }),
    ];
    const evidence = buildInsightEvidence({ transactions: rows, budgets: {}, scope: 'all', currencyCode: 'INR', today })!;
    const response = parseEvidenceResponse(JSON.stringify({ insights: [{
      type: 'period_comparison', title: 'Change', description: 'Recorded spending changed.',
      severity: 'info', evidenceIds: ['period-change', 'category-groceries'],
    }] }), evidence);
    expect(response.insights[0].evidenceIds).toEqual(['period-change', 'category-groceries']);
  });

  it('does not mistake an explicit zero allocation for a missing allocation', () => {
    const evidence = buildInsightEvidence({
      transactions: [makeTransaction({ id: 'zero', date: '2026-09-03', amount: 40,
        category: makeCategory('groceries') })],
      budgets: { '2026-09': budget('2026-09', 100,
        [{ categoryId: 'groceries', amount: 0 }]) },
      scope: 'all', currencyCode: 'INR', today,
    })!;
    const category = evidence.findings.find(finding => finding.id === 'budget-category-groceries')!;
    expect(category.facts).toContain('Saved allocations in matching months: 0.00');
    expect(category.facts.join(' ')).toContain('remaining -40.00');
    expect(category.facts.join(' ')).toContain('does not prove a deliberate no-spending rule');
  });

  it('excludes bank rows from card-only spending and compares an elapsed current month fairly', () => {
    const transactions = [
      makeTransaction({ id: 'previous', date: '2026-09-10', amount: 40,
        sourceType: SourceType.CreditCard }),
      makeTransaction({ id: 'after-matching-day', date: '2026-09-20', amount: 100,
        sourceType: SourceType.CreditCard }),
      makeTransaction({ id: 'current', date: '2026-10-10', amount: 60,
        sourceType: SourceType.CreditCard }),
      makeTransaction({ id: 'bank', date: '2026-10-10', amount: 500,
        sourceType: SourceType.Bank }),
    ];
    const evidence = buildInsightEvidence({ transactions, budgets: {}, scope: 'credit_card',
      currencyCode: 'INR', today, endingMonth: new Date(2026, 9, 1), months: 1 })!;
    const spending = evidence.findings.find(finding => finding.id === 'spending-total')!;
    expect(spending.facts).toContain('Net spending: 60.00');
    const comparison = evidence.findings.find(finding => finding.id === 'period-change')!;
    expect(comparison.facts).toContain('Previous window: 2026-09-01 to 2026-09-12');
    expect(comparison.facts).toContain('Previous gross/refunds/cashback/net: 40.00 / 0.00 / 0.00 / 40.00');
    expect(comparison.facts).toContain('Net change: 20.00');
  });

  it('builds twelve-month card evidence across years with matching current-month cutoffs', () => {
    const transactions = [
      ['previous-start', '2024-11-01', 10],
      ['previous-cutoff', '2025-10-12', 30],
      ['previous-late', '2025-10-13', 500],
      ['current-start', '2025-11-01', 20],
      ['current-cutoff', '2026-10-12', 40],
      ['future', '2026-10-13', 900],
    ].map(([id, date, amount]) => makeTransaction({
      id: String(id), date: String(date), amount: Number(amount), sourceType: SourceType.CreditCard,
    }));
    const evidence = buildInsightEvidence({ transactions, budgets: {}, scope: 'credit_card',
      currencyCode: 'INR', today: new Date(2026, 9, 12), endingMonth: new Date(2026, 9, 1), months: 12 });

    expect(evidence).toMatchObject({ start: '2025-11-01', end: '2026-10-12', observedRows: 2 });
    const comparison = evidence?.findings.find(finding => finding.id === 'period-change');
    expect(comparison?.facts).toContain('Previous window: 2024-11-01 to 2025-10-12');
    expect(comparison?.facts).toContain('Previous gross/refunds/cashback/net: 40.00 / 0.00 / 0.00 / 40.00');
    expect(comparison?.facts).toContain('Net change: 20.00');
  });

  it.each([
    ['unsupported length', 24, new Date(2026, 9, 1)],
    ['future ending month', 12, new Date(2026, 10, 1)],
  ] as const)('rejects %s for card evidence', (_, months, endingMonth) => {
    const transactions = [makeTransaction({ date: '2026-10-10', sourceType: SourceType.CreditCard })];
    expect(() => buildInsightEvidence({ transactions, budgets: {}, scope: 'credit_card',
      currencyCode: 'INR', today: new Date(2026, 9, 12), endingMonth, months })).toThrow('Choose a valid past or current card spending period.');
  });
});
