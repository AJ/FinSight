import { beforeEach, describe, expect, it } from 'vitest';
import { identityText, cardStatementKey } from '@/lib/statements/identity';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { analyzeNetPosition, mostRecentPerCard } from '@/lib/analytics';
import { getAPRForIssuer, DEFAULT_APR_BY_ISSUER } from '@/lib/creditCard/constants';
import { repaymentCardsFromStatements, calculateRepaymentPlan } from '@/lib/creditCard/repaymentPlanner';
import { groupStatementsByCard } from '@/lib/creditCard/statementGrouping';

function legacyStatement(id: string, identity: Record<string, unknown> = {}) {
  return { id, cardIssuer: 'Example', cardLastFour: '0001', cardHolder: 'Cardholder',
    fileName: 'old.pdf', parseDate: '2025-11-30', statementDate: '2025-11-30',
    statementPeriod: { start: '2025-11-01', end: '2025-11-30' }, paymentDueDate: '2025-12-20',
    totalDue: 100, minimumDue: 10, creditLimit: 1000, availableCredit: 900,
    previousBalance: 0, paymentsReceived: 0, purchasesAndCharges: 100,
    cashbackEarned: 0, rewardPoints: { openingBalance: 0, earned: 1, redeemed: 0, expired: 0, closingBalance: 1 },
    isPaid: false, apr: 0, ...identity };
}

beforeEach(() => {
  localStorage.clear();
  useCreditCardStore.setState({ statements: [] });
  useTransactionStore.setState({ transactions: [], bankSummaries: [] });
});

describe('malformed saved identity is read safely without a storage repair', () => {
  it.each([1234, true, {}, [], null, undefined])('does not stringify an unknown identity: %j', value => {
    expect(identityText(value)).toBe('Identity unavailable');
    expect(getAPRForIssuer(value)).toBe(DEFAULT_APR_BY_ISSUER.default);
    expect(getAPRForIssuer(value, 0)).toBe(0);
  });
  it('retains masked strings and valid recorded APR', () => {
    expect(identityText('0001')).toBe('0001');
    expect(cardStatementKey({ id: 's', cardIssuer: 'Example', cardLastFour: '0001' })).toBe('Example-0001');
  });
  it.each(['constructor', 'toString', '__proto__'])('does not read inherited properties as an issuer rate: %s', issuer => {
    expect(getAPRForIssuer(issuer)).toBe(DEFAULT_APR_BY_ISSUER.default);
    expect(Number.isFinite(getAPRForIssuer(issuer))).toBe(true);
  });
  it('keeps two matching malformed identities separate across selectors, totals and repayment', async () => {
    const statements = ['one', 'two'].map(id => legacyStatement(id, { cardIssuer: { name: 'Wrong type' }, cardLastFour: 1234, cardHolder: {} }));
    const raw = JSON.stringify({ state: { statements }, version: 0 });
    localStorage.setItem('credit-card-storage', raw);
    await useCreditCardStore.persist.rehydrate();
    const store = useCreditCardStore.getState();
    expect(store.getAllUniqueCards()).toHaveLength(2);
    expect(store.getAllUniqueCards().map(card => card.identityKey)).toEqual(['invalid-identity:one', 'invalid-identity:two']);
    expect(store.getAllUniqueCards().map(card => card.statementId)).toEqual(['one', 'two']);
    expect(store.getTotalOutstanding().value).toBeNull();
    expect(store.getTotalCreditLimit().value).toBeNull();
    expect(store.getUtilization().perCard.size).toBe(2);
    expect(store.getUtilization().aggregate).toBeNull();
    expect(store.getUtilization().totalDue).toBeNull();
    expect(store.getDueDates(new Date('2025-12-01')).map(bill => bill.statementId).sort()).toEqual(['one', 'two']);
    expect(store.getCashbackAnalysis().byCard).toHaveLength(2);
    expect(store.getRewardPointsAnalysis().byCard).toHaveLength(2);
    expect(store.getRewardPointsAnalysis().totalPointsAllCards).toBeNull();
    expect(store.getRewardPointsAnalysis().byCard.map(card => card.currentBalance)).toEqual([1, 1]);
    expect(store.getDebtTrapAnalysis().cards).toHaveLength(2);
    expect(mostRecentPerCard(store.statements).map(statement => statement.id).sort()).toEqual(['one', 'two']);
    expect(groupStatementsByCard(store.statements).size).toBe(2);
    const cards = repaymentCardsFromStatements(store.statements);
    expect(cards.map(card => card.issuer)).toEqual(['Identity unavailable', 'Identity unavailable']);
    const plan = calculateRepaymentPlan(cards, 50, 0, 'avalanche', 2, new Date(2025, 11, 1));
    expect(cards.map(card => card.balance)).toEqual([100, 100]);
    expect(cards.map(card => card.identityKey)).toEqual(['invalid-identity:one', 'invalid-identity:two']);
    expect(plan.status).toBe('identity_unavailable');
    const net = analyzeNetPosition([], store.statements, new Date(2025, 11, 1));
    expect(net.ccAmountCoverage.value).toBeNull();
    expect(net.ccUnpaidOutstanding).toBeNull();
    expect(net.cardOutstanding.map(card => card.outstanding)).toEqual([100, 100]);
    expect(localStorage.getItem('credit-card-storage')).toBe(raw);
  });
  it('shows an unavailable bank identity while preserving a known recorded balance', async () => {
    const raw = JSON.stringify({ state: { transactions: [], bankSummaries: [{ id: 'bank', accountNumber: 1234, bankName: {},
      openingBalance: 900, closingBalance: 1000, statementDate: '2025-11-30' }] }, version: 4 });
    localStorage.setItem('transaction-storage', raw);
    await useTransactionStore.persist.rehydrate();
    const result = analyzeNetPosition(useTransactionStore.getState().bankSummaries, [], new Date(2025, 11, 1));
    expect(result.bankLabel).toBe('Identity unavailable');
    expect(result.bankBalance).toBe(1000);
    expect(localStorage.getItem('transaction-storage')).toBe(raw);
  });
});
