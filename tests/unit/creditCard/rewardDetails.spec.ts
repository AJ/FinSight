import { beforeEach, describe, expect, it } from 'vitest';
import { checkRewardDetails, rewardCollectionSignature, rewardExpiryLabel } from '@/lib/creditCard/rewardDetails';
import { validateCCSummary, validateRewardsOutput } from '@/lib/verification/validationEngine';
import { mergeOutputs } from '@/lib/verification/mergeEngine';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import type { CreditCardStatement } from '@/types/creditCard';

const combined = { label: 'Adjusted/Lapsed', points: 50 };
const relative = { label: 'IN 30 DAYS', points: 100, date: null, days: 30, basis: 'in' };

describe('reported points details runtime boundary', () => {
  it('preserves signs, combined and unknown purposes rather than treating them all as expiry', () => {
    const changes = [combined, { label: 'Manual correction', points: -5 },
      { label: 'Forfeited', points: 10 }, { label: 'Disbursed', points: 0 }];
    expect(validateRewardsOutput({ rewardPoints: { changes, expiry: [relative] } }).data?.rewardPoints)
      .toMatchObject({ changes, expiry: [relative] });
  });
  for (const field of ['changes', 'expiry']) {
    it.each([null, []])(`${field} distinguishes explicitly none from unknown: %j`, value => {
      expect(checkRewardDetails({ [field]: value }).data).toEqual({ [field]: value });
    });
    it.each([{}, 'bad', true, 42])(`rejects nonarray ${field}: %j`, value => {
      expect(validateRewardsOutput({ rewardPoints: { [field]: value } }).valid).toBe(false);
    });
  }
  it('keeps old four-field results unchanged without manufacturing new arrays', () => {
    expect(checkRewardDetails({}).data).toEqual({});
    expect(validateRewardsOutput({ rewardPoints: { earned: 0 } }).data?.rewardPoints)
      .toEqual({ opening: null, earned: 0, redeemed: null, closing: null });
  });
  it('does not rename or reclassify a printed combined label from spurious model metadata', () => {
    expect(checkRewardDetails({ changes: [{ ...combined, kind: 'adjustment' }] }).data.changes)
      .toEqual([combined]);
  });
  it.each([null, 1, {}, { kind: 'expired', label: '', points: 1 },
    { label: 'Spent', points: NaN }, { kind: 'expired', label: 'Expired', points: '1' },
    { kind: 'expired', label: 'Expired', points: Infinity }])('rejects malformed changes: %j', item => {
    expect(validateRewardsOutput({ rewardPoints: { changes: [item] } }).valid).toBe(false);
  });
  it.each([{ points: -1 }, { points: '1' }, { days: 0 }, { days: 1.5 }, { days: Infinity },
    { date: '2026-02-30' }, { date: {} }, { basis: 'next' }, { label: [] }])('rejects malformed expiry: %j', override => {
    expect(validateRewardsOutput({ rewardPoints: { expiry: [{ ...relative, ...override }] } }).valid).toBe(false);
  });
  it('preserves unknown quantities and non-day periods verbatim without guessing dates', () => {
    const result = checkRewardDetails({ expiry: [{ label: 'Within next two billing cycles', points: null }] });
    expect(result.errors).toEqual([]);
    expect(result.data.expiry).toEqual([{ label: 'Within next two billing cycles', points: null, date: null, days: null, basis: 'unspecified' }]);
    expect(result.data.expiry?.map(rewardExpiryLabel)).toEqual(['Within next two billing cycles']);
  });
  it('does not treat reordered source entries as a disagreement', () => {
    const a = checkRewardDetails({ changes: [{ label: 'Forfeited', points: 2 }, combined] }).data.changes;
    const b = checkRewardDetails({ changes: [combined, { label: 'Forfeited', points: 2 }] }).data.changes;
    if (!a || !b) throw new Error('Expected checked changes');
    expect(rewardCollectionSignature(a)).toBe(rewardCollectionSignature(b));
  });
  it('prefers the dedicated complete collection, warns, and never stitches overlapping model reports', () => {
    const summary = validateCCSummary({ rewardPoints: { changes: [combined], expiry: [relative] } }).data;
    const rewards = validateRewardsOutput({ rewardPoints: { changes: [{ ...combined, points: 60 }], expiry: null } }).data;
    if (!summary || !rewards) throw new Error('Expected checked fixtures');
    const result = mergeOutputs('credit_card', summary, { transactions: [] }, rewards, []);
    expect(result.summary).toMatchObject({ rewardPoints: { changes: [{ ...combined, points: 60 }], expiry: [relative] } });
    expect(result.meta.warnings.join(' ')).toContain('other points changes');
    expect(summary.rewardPoints?.changes).toEqual([combined]);
  });
});

describe('saved report selection and current expiry alerts', () => {
  beforeEach(() => { localStorage.clear(); useCreditCardStore.setState({ statements: [] }); });
  const points = { openingBalance: 100, earned: 0, redeemed: 0, expired: null, closingBalance: 100 };
  const base: CreditCardStatement = { id: 'cc', cardIssuer: 'Example', cardLastFour: '1234', fileName: 'fixture',
    parseDate: new Date('2026-10-01'), statementDate: new Date('2026-10-01'), statementPeriod: { start: null, end: null },
    paymentDueDate: null, totalDue: 10, minimumDue: 1, creditLimit: 100, availableCredit: 90,
    previousBalance: 0, paymentsReceived: 0, purchasesAndCharges: 10, isPaid: false,
    rewardPoints: points };
  it('retains all relative buckets after reload but makes no exact-date alert or expiry sum', async () => {
    const details = checkRewardDetails({ changes: [combined], expiry: [relative, { ...relative, days: 60, points: 200, basis: 'within' }] }).data;
    useCreditCardStore.getState().addStatement({ ...base, rewardPoints: { ...points, ...details } });
    await useCreditCardStore.persist.rehydrate();
    const result = useCreditCardStore.getState().getRewardPointsAnalysis(new Date('2026-10-28'));
    expect(result.byCard[0].reportedDetails).toEqual(details);
    expect(result.byCard[0].totalExpired).toBeNull();
    expect(result.byCard[0].expiryKnown).toBe(true);
    expect(result.expiringSoon).toEqual([]);
  });
  it('alerts only exact printed dates within the current window, retaining other dates in the report', () => {
    const details = checkRewardDetails({ expiry: [
      { ...relative, date: '2026-11-10', days: null }, { ...relative, date: '2025-11-10', days: null },
      { ...relative, date: '2028-11-10', days: null }, relative] }).data;
    useCreditCardStore.getState().addStatement({ ...base, rewardPoints: { ...points, ...details } });
    const result = useCreditCardStore.getState().getRewardPointsAnalysis(new Date('2026-10-28'));
    expect(result.expiringSoon).toHaveLength(1);
    expect(result.expiringSoon[0].expiryDate).toEqual(new Date(2026, 10, 10));
    expect(result.byCard[0].reportedDetails?.expiry).toHaveLength(4);
  });
  it('reads legacy single-date expiry without migrating or double counting it beside a new report', () => {
    useCreditCardStore.getState().addStatement({ ...base, rewardPoints: { ...points, expiringNext: 10,
      expiringNextDate: new Date(2026, 10, 10) } });
    expect(useCreditCardStore.getState().getRewardPointsAnalysis(new Date('2026-10-28')).expiringSoon).toHaveLength(1);
    useCreditCardStore.getState().updateStatement(base.id, { rewardPoints: { ...points,
      expiringNext: 10, expiringNextDate: new Date(2026, 10, 10), expiry: [] } });
    expect(useCreditCardStore.getState().getRewardPointsAnalysis(new Date('2026-10-28')).expiringSoon).toEqual([]);
  });

  const now = new Date(2026, 9, 28, 12);
  const dated = { label: 'Expires', points: 25, date: '2026-11-10', days: null, basis: 'unspecified' as const };
  it('excludes future balances, activity and cashback without removing history', () => {
    const store = useCreditCardStore.getState();
    store.addStatements([
      { ...base, cashbackEarned: 10, rewardPoints: { ...points, expiry: [dated] } },
      { ...base, id: 'later', statementDate: new Date(2026, 9, 28, 13), cashbackEarned: 50,
        rewardPoints: { ...points, closingBalance: 900, earned: 800, redeemed: 50, expired: 10 } },
    ]);
    expect(store.getRewardPointsAnalysis(now)).toMatchObject({ excludedFutureCount: 1, totalPointsAllCards: 100,
      byCard: [{ totalEarned: 0, totalRedeemed: 0, totalExpired: null }], expiringSoon: [{ points: 25 }] });
    expect(store.getCashbackAnalysis(now)).toMatchObject({ excludedFutureCount: 1, totalCashbackAllCards: 10 });
    expect(store.getRewardPointsAnalysis(new Date(2026, 9, 28, 13)).totalPointsAllCards).toBe(900);
    expect(useCreditCardStore.getState().statements).toHaveLength(2);
  });

  it('does not report zero when all statements are future dated', () => {
    const store = useCreditCardStore.getState();
    store.addStatement({ ...base, statementDate: new Date(2026, 11, 1), cashbackEarned: 25 });
    expect(store.getRewardPointsAnalysis(now)).toMatchObject({ excludedFutureCount: 1, byCard: [], totalPointsAllCards: null });
    expect(store.getCashbackAnalysis(now)).toMatchObject({ excludedFutureCount: 1, byCard: [], totalCashbackAllCards: null });
  });

  it.each([false, true])('withholds conflicting same-day balances and alerts regardless of order, reversed=%s', reversed => {
    const store = useCreditCardStore.getState();
    const rows = [
      { ...base, statementDate: new Date(2026, 9, 1, 1), rewardPoints: { ...points, expiry: [dated] } },
      { ...base, id: 'tie', statementDate: new Date(2026, 9, 1, 12), rewardPoints: { ...points, closingBalance: 999, expiry: [] } },
      { ...base, id: 'unrelated', cardLastFour: '8888', rewardPoints: { ...points, closingBalance: 77 } },
    ];
    store.addStatements(reversed ? rows.reverse() : rows);
    const result = store.getRewardPointsAnalysis(now);
    expect(result.byCard.find(c => c.cardLastFour === '1234')).toMatchObject({ currentBalance: null, snapshotConflict: true });
    expect(result.totalPointsAllCards).toBe(77);
    expect(result.coverage.missingIds).toEqual(['Example ****1234']);
    expect(result.expiringSoon).toEqual([]);
  });

  it('counts identical latest reports once for balance and alerts even with reordered expiry rows', () => {
    const store = useCreditCardStore.getState();
    const other = { ...dated, points: 12, date: '2026-11-09' };
    store.addStatements([{ ...base, rewardPoints: { ...points, expiry: [dated, other] } },
      { ...base, id: 'copy', rewardPoints: { ...points, expiry: [other, dated] } }]);
    expect(store.getRewardPointsAnalysis(now)).toMatchObject({ totalPointsAllCards: 100,
      expiringSoon: [{ points: 12 }, { points: 25 }] });
  });

  it('counts expiry days inclusively from today through day 90, independently of time', () => {
    const store = useCreditCardStore.getState();
    store.addStatement({ ...base, rewardPoints: { ...points,
      expiry: ['2026-10-27', '2026-10-28', '2027-01-26', '2027-01-27'].map((date,i) => ({ ...dated, date, points: i + 1 })) } });
    expect(store.getRewardPointsAnalysis(now).expiringSoon.map(x => x.points)).toEqual([2, 3]);
  });

  it('keeps ambiguous expiry wording and quantity without assuming a date or discarding valid entries', async () => {
    const ambiguous = { ...dated, label: 'Valid until', date: '10/11/2026', points: 1234 };
    const rewardPoints = { ...points, expiry: [ambiguous, dated] };
    for (const checked of [validateCCSummary({ rewardPoints }), validateRewardsOutput({ rewardPoints })]) {
      expect(checked.valid).toBe(true);
      expect(checked.data?.rewardPoints?.expiry?.[0]).toMatchObject({ date: null, points: 1234 });
      expect(checked.data?.rewardPoints?.expiry?.[0].label).toContain('10/11/2026');
    }
    useCreditCardStore.getState().addStatement({ ...base, rewardPoints });
    await useCreditCardStore.persist.rehydrate();
    const result = useCreditCardStore.getState().getRewardPointsAnalysis(now);
    expect(result.expiringSoon.map(x => x.points)).toEqual([25]);
    expect(result.byCard[0].reportedDetails?.expiry?.map(rewardExpiryLabel)).toEqual(['Valid until 10/11/2026', 'On 10 Nov 2026']);
  });

  it('does not turn an ambiguous legacy expiration into a dated alert on reload', async () => {
    localStorage.setItem('credit-card-storage', JSON.stringify({ version: 0, state: { statements: [
      { ...base, rewardPoints: { ...points, expiringNext: 120, expiringNextDate: '10/11/2026' } },
    ] } }));
    await useCreditCardStore.persist.rehydrate();
    const result = useCreditCardStore.getState().getRewardPointsAnalysis(now);
    expect(result.expiringSoon).toEqual([]);
    expect(result.byCard[0].reportedDetails?.expiry).toMatchObject([{ label: '10/11/2026', date: null, points: 120 }]);
  });
});
