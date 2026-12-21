import { describe, expect, it } from 'vitest';
import { buildInsightEvidence } from '@/lib/insights/evidence';
import { buildEvidencePrompt, parseEvidenceResponse } from '@/lib/insights/evidencePrompt';
import { formatCurrency } from '@/lib/currencyFormatter';
import { createCurrencyDecimalFormatter } from '@/lib/currencyPrecision';
import { makeBudgetPeriod, makeCategory, makeTransaction } from '@tests/unit/factories';
import { SourceType, TransactionType } from '@/types';

const today = new Date(2026, 9, 16);
const card = (currency: string, date = '2025-12-15') => makeTransaction({ date,
  localCurrency: currency, sourceType: SourceType.CreditCard,
  transactionSubType: 'purchase', category: makeCategory('groceries') });
const input = { budgets: {}, scope: 'credit_card' as const, currencyCode: 'INR', today,
  endingMonth: new Date(2025, 11, 1), months: 1 };

describe('Insights monetary boundaries', () => {
  it('preserves three decimals for spending, refunds, comparisons, merchant samples and budgets', () => {
    const evidence = buildInsightEvidence({ ...input, currencyCode: 'BHD',
      transactions: [
        card('BHD').cloneWith({ amount: 1.234, merchant: 'Grocer' }),
        card('BHD', '2025-12-16').cloneWith({ amount: 0.003, merchant: 'Grocer', type: TransactionType.Credit, transactionSubType: 'refund' }),
        card('BHD', '2025-11-15').cloneWith({ amount: 2.111, merchant: 'Grocer' }),
      ],
      budgets: { '2025-12': makeBudgetPeriod({ month: '2025-12', income: 2, allocations: [{ categoryId: 'groceries', amount: 1 }] }) },
    })!;
    const facts = (id: string) => evidence.findings.find(finding => finding.id === id)?.facts;
    expect(facts('spending-total')).toContain('Net spending: 1.231');
    expect(facts('category-groceries')).toContain('Net category spending after assigned refunds: 1.231');
    expect(facts('merchant-1')).toContain('Assigned refunds: 0.003; net: 1.231');
    expect(facts('merchant-1')).toContain('Largest sampled purchases: 2025-12-15 1.234');
    expect(facts('purchase-1')).toContain('Purchase amount: 1.234');
    expect(facts('period-change')).toContain('Net change: -0.880');
    expect(facts('budget-overall')).toContain('Overall remaining: 0.769');
    expect(facts('budget-category-groceries')).toContain('Category remaining across matching months: -0.231');
  });

  it.each([['JPY', 1200, '1200'], ['INR', 1234.56, '1234.56']] as const)(
    'formats %s amounts without grouping and with the currency precision', (code, amount, expected) => {
      const evidence = buildInsightEvidence({ ...input, transactions: [card(code).cloneWith({ amount })] })!;
      expect(evidence.currencyCode).toBe(code);
      expect(evidence.findings.find(finding => finding.id === 'purchase-1')?.facts).toContain(`Purchase amount: ${expected}`);
    });

  it('retains the precision of receipts and labels empty receipts in the configured currency', () => {
    const income = makeTransaction({ date: '2025-12-16', localCurrency: 'BHD', amount: 2.345,
      type: 'credit', sourceType: SourceType.Bank, transactionSubType: 'income', category: makeCategory('income') });
    const evidence = buildInsightEvidence({ ...input, scope: 'all', currencyCode: 'JPY',
      transactions: [card('BHD'), income] })!;
    const facts = evidence.findings.find(finding => finding.id === 'spending-total')?.facts;
    expect(evidence.currencyCode).toBe('BHD');
    expect(facts).toContain('Identified earnings: 2.345 BHD');
    expect(facts).toContain('Borrowing received: 0 JPY');
  });

  it('preserves four decimals at the shared formatting boundary', () => {
    const currency = { code: 'CLF', symbol: 'UF', name: 'Unidad de Fomento' };
    const amount = -1234.5678;
    expect(createCurrencyDecimalFormatter(currency.code)(amount)).toBe('-1234.5678');
    expect(formatCurrency(amount, currency)).toMatch(/^-.*1,234\.5678$/);
  });

  it('blocks mixed spending within the selected month', () => {
    const evidence = buildInsightEvidence({ ...input, transactions: [card('INR'), card('USD')] })!;
    expect(evidence.monetaryIssue).toMatch(/INR, USD/);
    expect(evidence.findings).toEqual([]);
  });
  it('isolates card/date scope and ignores original foreign units', () => {
    const foreign = card('INR').cloneWith({ originalCurrency: { code: 'USD', symbol: '$', name: 'US Dollar' }, originalAmount: 5 });
    const bank = makeTransaction({ date: '2025-12-15', localCurrency: 'USD', sourceType: SourceType.Bank });
    const evidence = buildInsightEvidence({ ...input, transactions: [foreign, bank, card('USD', '2024-01-01')] })!;
    expect(evidence.monetaryIssue).toBeUndefined();
    expect(evidence.currencyCode).toBe('INR');
  });
  it('retains non-base spending but excludes base-currency budget comparisons', () => {
    const evidence = buildInsightEvidence({ ...input, transactions: [card('USD')],
      budgets: { '2025-12': makeBudgetPeriod({ month: '2025-12', income: 500 }) } })!;
    expect(evidence.currencyCode).toBe('USD');
    expect(evidence.findings.some(f => f.family === 'budget')).toBe(false);
    expect(evidence.budgetNotice).toMatch(/INR budgets/);
  });
  it('keeps the selected month when only the comparison is incompatible', () => {
    const evidence = buildInsightEvidence({ ...input, transactions: [card('INR'), card('USD', '2025-11-15')] })!;
    expect(evidence.monetaryIssue).toBeUndefined();
    expect(evidence.findings.some(f => f.id === 'purchase-1')).toBe(true);
    expect(evidence.findings.some(f => f.id === 'period-change')).toBe(false);
    expect(buildEvidencePrompt(evidence)).toMatch(/comparison.*INR.*USD/i);
  });

  it('uses only base-currency activity in saved months and discloses exclusions to the model', () => {
    const bank = makeTransaction({ date: '2025-12-15', amount: 1000, localCurrency: 'INR',
      category: makeCategory('groceries'), sourceType: SourceType.Bank, transactionSubType: 'purchase' });
    const transactions = [card('INR').cloneWith({ amount: 2000 }), bank,
      makeTransaction({ date: '2025-12-15', amount: 20, localCurrency: 'USD', sourceType: SourceType.Bank }),
      makeTransaction({ date: '2025-11-15', amount: 30, localCurrency: 'USD', sourceType: SourceType.Bank })];
    const budgets = { '2025-12': makeBudgetPeriod({ month: '2025-12', income: 5000,
      allocations: [{ categoryId: 'groceries', amount: 3500 }] }) };
    const evidence = buildInsightEvidence({ ...input, months: 12, transactions, budgets })!;
    expect(evidence.monetaryIssue).toBeUndefined();
    expect(evidence.budgetNotice).toMatch(/1 transaction billed in USD/);
    expect(buildEvidencePrompt(evidence)).toContain(evidence.budgetNotice);
    expect(evidence.findings.find(f => f.id === 'budget-overall')?.facts).toEqual(expect.arrayContaining([
      'Budget activity in matching dates: 3000.00', 'Card spending within that activity: 2000.00',
      'Overall remaining: 2000.00', expect.stringContaining('months without saved budgets: 11')]));
    expect(evidence.findings.find(f => f.id === 'budget-category-groceries')?.facts)
      .toContain('Category remaining across matching months: 500.00');
    expect(buildInsightEvidence({ ...input, months: 12, transactions: transactions.slice(0, 1), budgets })!.identity)
      .not.toBe(evidence.identity);
  });

  it.each([['INR', 100.04, 128.05, 228.09], ['JPY', 100, 128, 228], ['BHD', 0.1, 0.2, 0.3]] as const)(
    'never divides by a fully refunded %s baseline', (code, a, b, refund) => {
      const prior = card(code, '2025-11-15');
      const transactions = [card(code), prior.cloneWith({ amount: a }), prior.cloneWith({ id: 'b', amount: b }),
        prior.cloneWith({ id: 'refund', amount: refund, type: TransactionType.Credit, transactionSubType: 'refund' })];
      const comparison = buildInsightEvidence({ ...input, transactions })!.findings.find(f => f.id === 'period-change')!;
      expect(comparison.facts.join(' ')).toContain('zero baseline');
      expect(comparison.display?.measures).toContainEqual({ label: 'Previous net', value: 0, unit: 'currency' });
      expect(comparison.display?.measures.some(m => m.unit === 'percent')).toBe(false);
    });

  it('includes refunds across both food categories without calling a net refund a concentration', () => {
    const transactions = [card('INR').cloneWith({ amount: 100, category: 'dining' }),
      card('INR').cloneWith({ amount: 150, type: TransactionType.Credit, transactionSubType: 'refund' })];
    const food = buildInsightEvidence({ ...input, transactions })!.findings.find(f => f.id === 'category-food')!;
    expect(food.facts).toContain('Combined net category spending: -50.00');
    expect(food.display?.measures.some(m => m.unit === 'percent')).toBe(false);
  });

  it('keeps closed periods current across days and unrelated imports, but refreshes a moving window', () => {
    const transactions = [card('INR')];
    const id = buildInsightEvidence({ ...input, transactions })!.identity;
    const today = new Date(2026, 9, 17);
    expect(buildInsightEvidence({ ...input, transactions, today })!.identity).toBe(id);
    expect(buildInsightEvidence({ ...input, transactions: [...transactions,
      makeTransaction({ date: '2025-12-15', sourceType: SourceType.Bank })] })!.identity).toBe(id);
    const ongoing = { ...input, transactions, endingMonth: input.today, months: 12 };
    expect(buildInsightEvidence(ongoing)!.identity).not.toBe(buildInsightEvidence({ ...ongoing, today })!.identity);
  });

  it('rejects arrays masquerading as severity strings while preserving valid entries', () => {
    const evidence = buildInsightEvidence({ ...input, transactions: [card('INR')] })!;
    const valid = { title: 'Purchase', description: 'One purchase', type: 'anomaly',
      severity: 'info', evidenceIds: ['purchase-1'] };
    const result = parseEvidenceResponse(JSON.stringify({ insights: [{ ...valid, severity: ['info'] }, valid] }), evidence);
    expect(result.rejected).toBe(1);
    expect(result.insights.map(i => i.severity)).toEqual(['info']);
  });

  it('supplies the accepted type for each reference and rejects a bare array or mismatched type', () => {
    const evidence = buildInsightEvidence({ ...input, transactions: [card('INR')] })!;
    const prompt = JSON.parse(buildEvidencePrompt(evidence));
    expect(prompt.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'purchase-1', insightType: 'anomaly' }),
      expect.objectContaining({ id: 'category-food', insightType: 'category_trend' }),
    ]));
    const entry = { title: 'Sample', description: 'Purchase', type: 'budget_alert',
      severity: 'info', evidenceIds: ['purchase-1'] };
    expect(() => parseEvidenceResponse(JSON.stringify([entry]), evidence)).toThrow(/insights array/);
    expect(() => parseEvidenceResponse(JSON.stringify({ insights: [entry] }), evidence)).toThrow(/supporting evidence/);
  });

  it('keeps the combined net separate from the share when a grocery refund offsets dining', () => {
    const transactions = [card('INR').cloneWith({ amount: 100, category: 'dining' }),
      card('INR').cloneWith({ amount: 30, type: TransactionType.Credit, transactionSubType: 'refund' }),
      card('INR').cloneWith({ amount: 100, category: 'shopping' })];
    const food = buildInsightEvidence({ ...input, transactions })!.findings.find(f => f.id === 'category-food')!;
    expect(food.facts).toContain('Combined net category spending: 70.00');
    expect(food.display?.measures.filter(m => m.unit === 'percent').map(m => m.value)).toEqual([50]);
  });

  it('invalidates saved evidence when billed currency changes, without changing source rows', () => {
    const rows = [card('INR')];
    const before = JSON.stringify(rows);
    const first = buildInsightEvidence({ ...input, transactions: rows })!;
    expect(JSON.stringify(rows)).toBe(before);
    expect(buildInsightEvidence({ ...input, transactions: [card('USD').cloneWith({ id: rows[0].id })] })!.identity).not.toBe(first.identity);
  });
});
