import { afterEach, expect, it, vi } from 'vitest';
import { computeUtilization, selectCardStatements } from '@/lib/analytics';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import type { CreditCardStatement } from '@/types/creditCard';

const day = (value: string) => new Date(`${value}T00:00:00`);
const card = (input: Partial<CreditCardStatement> = {}): CreditCardStatement => ({
  id: 'a', fileName: 'synthetic', parseDate: day('2025-11-02'), cardIssuer: 'Example', cardLastFour: '1234',
  statementDate: day('2025-11-02'), paymentDueDate: null, statementPeriod: { start: null, end: null },
  totalDue: 100, minimumDue: null, creditLimit: 1000, availableCredit: null, previousBalance: null,
  purchasesAndCharges: null, paymentsReceived: null, isPaid: false, ...input,
});
afterEach(() => { vi.useRealTimers(); useCreditCardStore.setState({ statements: [] }); });

it('retains each latest recorded card regardless of age, with one shared weighted calculation', () => {
  vi.useFakeTimers({ now: day('2026-10-15') });
  const rows = [card({ id: 'older', statementDate: day('2025-10-02'), totalDue: 900 }),
    card(), card({ id: 'b', cardLastFour: '5678', statementDate: day('2026-10-01'), totalDue: 900, creditLimit: 3000 })];
  // 10% and 30% average to 20%, but the larger limit carries more weight.
  const result = computeUtilization(rows, day('2026-10-15'));
  expect(result).toMatchObject({ aggregate: 0.25, totalDue: 1000, totalLimit: 4000, eligibleCount: 2, missingIds: [] });
  expect(computeUtilization([...rows].reverse(), day('2026-10-15'))).toEqual(result);
  useCreditCardStore.setState({ statements: rows });
  expect(useCreditCardStore.getState().getUtilization()).toEqual(result);
});

it('does not replace an unknown latest amount with an older known amount, or drop its card silently', () => {
  const rows = [card({ id: 'older', statementDate: day('2025-10-02'), totalDue: 500 }), card({ totalDue: null }),
    card({ id: 'b', cardLastFour: '5678', totalDue: 200, creditLimit: 2000 })];
  const result = computeUtilization(rows, day('2026-10-15'));
  expect(result).toMatchObject({ aggregate: 0.1, totalDue: 200, totalLimit: 2000, eligibleCount: 1,
    missingIds: ['Example ****1234'] });
  expect(result.perCard.get('Example-1234')).toMatchObject({ totalDue: null, utilization: null, reason: 'Amount due missing' });
});

it('a paid latest statement contributes zero debt and its full limit; zero or unknown limit is unavailable', () => {
  const result = computeUtilization([card({ totalDue: null, isPaid: true }),
    card({ id: 'b', cardLastFour: '5678', totalDue: 200, creditLimit: 2000 }),
    card({ id: 'c', cardLastFour: '9012', creditLimit: 0 })], day('2026-10-15'));
  expect(result.aggregate).toBeCloseTo(200 / 3000);
  expect(result.perCard.get('Example-1234')?.utilization).toBe(0);
  expect(result.perCard.get('Example-9012')?.utilization).toBeNull();
  expect(computeUtilization([card({ creditLimit: null })]).aggregate).toBeNull();
});

it('uses existing labelled fallback date evidence and still respects an explicit historical cutoff', () => {
  const period = card({ statementDate: null, statementPeriod: { start: null, end: day('2025-11-01') } });
  const result = computeUtilization([period, card({ id: 'later', statementDate: day('2025-12-02'), totalDue: 800 })], day('2025-11-15'));
  expect(result.aggregate).toBe(0.1);
  expect(result.perCard.get('Example-1234')).toMatchObject({ dateEvidence: { basis: 'period_end', date: day('2025-11-01') } });
  expect(computeUtilization([card({ statementDate: day('2025-12-02') })], day('2025-11-15')).aggregate).toBeNull();
  expect(selectCardStatements([period, card({ id: 'future', statementDate: day('2025-12-02') })], day('2025-11-15')))
    .toMatchObject({ selected: [{ statement: { id: 'a' }, evidence: { basis: 'period_end' } }],
      excluded: [{ statement: { id: 'future' }, reason: 'after_calculation_date' }] });
  const unknown = computeUtilization([card({ statementDate: null })], day('2026-10-15'));
  expect(unknown.aggregate).toBe(0.1);
  expect(unknown.perCard.get('Example-1234')).toMatchObject({ dateEvidence: { date: null, basis: null } });
});

it('uses the current instant in the store and keeps the date paired with the amount in comparison', () => {
  vi.useFakeTimers({ now: new Date(2026, 3, 20, 12) });
  const past = new Date(2026, 3, 20, 9);
  const future = new Date(2026, 3, 20, 18);
  useCreditCardStore.setState({ statements: [
    card({ statementDate: past }),
    card({ id: 'later', statementDate: future, totalDue: 900 }),
  ] });
  const store = useCreditCardStore.getState();
  expect(store.getUtilization().aggregate).toBe(0.1);
  const comparison = () => store.getCardComparison([], day('2025-11-01'), day('2025-11-30'))[0];
  expect(comparison()).toMatchObject({ utilization: 0.1, utilizationDate: { date: past } });
  vi.setSystemTime(future);
  expect(comparison()).toMatchObject({ utilization: 0.9, utilizationDate: { date: future } });
});
