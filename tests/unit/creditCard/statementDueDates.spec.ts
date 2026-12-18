import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { paymentStatement } from './paymentFixture';

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 9, 26, 12) });
  useCreditCardStore.setState({ statements: [] });
});
afterEach(() => { vi.useRealTimers(); });

it('excludes zero and confirmed-paid bills without hiding unknown or positive obligations', () => {
  useCreditCardStore.getState().addStatements([
    paymentStatement({ id: 'zero', totalDue: 0, minimumDue: 0, paymentDueDate: new Date(2026, 9, 25) }),
    paymentStatement({ id: 'unknown', cardLastFour: '5678', totalDue: null, paymentDueDate: null }),
    paymentStatement({ id: 'positive', cardLastFour: '9012', totalDue: 1200, paymentDueDate: new Date(2026, 9, 28) }),
    paymentStatement({ id: 'paid', cardLastFour: '3456', totalDue: 800, isPaid: true }),
  ]);
  expect(useCreditCardStore.getState().getDueDates().map(row => [row.cardLastFour, row.totalDue]))
    .toEqual([['9012', 1200], ['5678', null]]);
  expect(useCreditCardStore.getState().statements.find(s => s.id === 'zero')?.isPaid).toBe(false);
});

it('selects the eligible bill before filtering paid and zero amounts, including timestamps earlier today', () => {
  const store = useCreditCardStore.getState();
  const now = new Date(2026, 9, 26, 12);
  store.addStatements([
    paymentStatement({ id: 'older' }),
    paymentStatement({ id: 'noon', statementDate: now, totalDue: 1200 }),
    paymentStatement({ id: 'evening', statementDate: new Date(2026, 9, 26, 18), totalDue: 9000 }),
    paymentStatement({ id: 'future-only', cardLastFour: '0002', statementDate: null,
      statementPeriod: { start: null, end: new Date(2026, 10, 2) } }),
  ]);
  expect(store.getDueDates(now).map(item => item.statementId)).toEqual(['noon']);
  store.markStatementPaid('noon', now, 1200);
  expect(store.getDueDates(now)).toEqual([]);
  expect(store.getDueDates(new Date(2026, 9, 26, 18)).map(item => item.statementId)).toEqual(['evening']);
});
