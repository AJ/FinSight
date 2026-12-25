import { beforeEach, expect, it, vi } from 'vitest';
import { makeTransaction } from '@tests/unit/factories';
import { Transaction } from '@/models/Transaction';
import { SourceType, TransactionType, CategorizedBy, AnomalyType } from '@/types';
import { savedEditOf } from '@tests/unit/savedEditOf';
import { applyCategorizationResults } from '@/lib/categorization/aiCategorizer';
import { mergeRecategorizedTransactions } from '@/lib/services/transactionEnrichmentService';
import { buildSavedTransactionEdit, type SavedTransactionEdit } from '@/lib/services/transactionEdit';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useMerchantRuleStore } from '@/lib/store/merchantRuleStore';
import { computeFlowMetrics } from '@/lib/analytics';
import { detectAnomalies } from '@/lib/anomaly/detector';
import { activeAnomalyTypes, applyVerificationReviewReasons, buildReviewFlagChange, validateEditableTransactionFields } from '@/lib/review/reviewReasons';

it('date edits clear only date uncertainty, retaining source text and other advisories', () => {
  const original = purchase().cloneWith({ sourceDateText: '10/11/2025',
    reviewReasons: ['date_interpretation_uncertain', 'fingerprint_collision'] });
  const changed = buildSavedTransactionEdit(original, { ...savedEditOf(original), date: new Date(2025, 10, 11) }).transaction;
  expect(changed.reviewReasons).toEqual(['fingerprint_collision']);
  expect(changed.sourceDateText).toBe('10/11/2025');
  expect(changed.verificationConfidence).toBeUndefined();
  expect(original.reviewReasons).toContain('date_interpretation_uncertain');
});

it('whole-flag dismissal and restore preserve uncertainty evidence without changing date or confidence', () => {
  const original = purchase().cloneWith({ sourceDateText: '10/11/2025',
    reviewReasons: ['date_interpretation_uncertain', 'fingerprint_collision'], verificationConfidence: .8 });
  const dismissed = buildReviewFlagChange(original, true);
  expect(dismissed.reviewReasons).toEqual([]);
  expect(dismissed.dismissedReviewReasons).toEqual(original.reviewReasons);
  expect(dismissed.date.getTime()).toBe(original.date.getTime());
  expect(dismissed.verificationConfidence).toBe(.8);
  expect(buildReviewFlagChange(dismissed, false).reviewReasons).toEqual(original.reviewReasons);
  const edited = buildSavedTransactionEdit(dismissed, { ...savedEditOf(dismissed), amount: 999 }).transaction;
  expect(edited.dismissedReviewReasons).toContain('date_interpretation_uncertain');
  expect(buildSavedTransactionEdit(edited, { ...savedEditOf(edited), date: new Date(2025, 10, 11) }).transaction.dismissedReviewReasons)
    .toEqual(['fingerprint_collision']);
});

const period = { start: new Date(2025, 10, 1), end: new Date(2025, 10, 30, 23, 59, 59, 999) };
const purchase = () => makeTransaction({ id: 'saved-row', amount: 1000, date: '2025-11-10',
  transactionSubType: 'purchase', description: 'SYNTHETIC SHOP', sourceType: SourceType.Bank });

it('saves and removes an original charge independently of the billed amount and currency', () => {
  const original = purchase();
  const usd = { code: 'USD', name: 'US Dollar', symbol: '$' };
  const draft = savedEditOf(original);
  expect(() => buildSavedTransactionEdit(original, {
    ...draft, international: { isInternational: true, originalCurrency: usd },
  })).toThrow('Enter a valid non-negative original amount.');
  const added = buildSavedTransactionEdit(original, {
    ...draft, international: { isInternational: true, originalCurrency: usd, originalAmount: 31.08 },
  }).transaction;
  expect(added).toMatchObject({ isInternational: true, originalCurrency: usd, originalAmount: 31.08,
    amount: original.amount, localCurrency: original.localCurrency });
  const removed = buildSavedTransactionEdit(added, {
    ...savedEditOf(added), international: { isInternational: false },
  }).transaction;
  expect(removed).toMatchObject({ isInternational: false, amount: original.amount, localCurrency: original.localCurrency });
  expect(removed.originalCurrency).toBeUndefined();
  expect(removed.originalAmount).toBeUndefined();
});

it.each(['', ' ', '\t\n', '\u00a0'])('required-field validation rejects blank narration %j without changing the draft', description => {
  const draft = { date: new Date(2025, 10, 10), amount: 100, description };
  const before = { ...draft };
  expect(validateEditableTransactionFields(draft)).toBe('Enter a transaction description.');
  expect(draft).toEqual(before);
  expect(validateEditableTransactionFields({ ...draft, description: 'Complete merchant reference 123' })).toBeNull();
});

it('stages a missing-field flag for a blank description and clears it after a valid edit', () => {
  const [flagged] = applyVerificationReviewReasons([purchase().cloneWith({ description: ' ' })]);
  expect(flagged.reviewReasons).toContain('missing_or_invalid_field');
  expect(() => buildReviewFlagChange(flagged, true, 'import')).toThrow('Correct the required fields');
  const corrected = buildSavedTransactionEdit(flagged, { ...savedEditOf(flagged), description: 'Merchant purchase' }).transaction;
  expect(corrected.reviewReasons).not.toContain('missing_or_invalid_field');
});

beforeEach(() => {
  useTransactionStore.setState({ transactions: [], bankSummaries: [] });
  useMerchantRuleStore.setState({ rules: [] });
});

it.each<Partial<SavedTransactionEdit>>([
  { amount: 1250 },
  { date: new Date(2025, 10, 20) },
  { description: 'A COMPLETELY DIFFERENT PHARMACY' },
  { transactionSubType: 'debt', category: 'cc_bill_payment' },
])('saved edits refresh both sides of a removed duplicate relationship: %o', async changed => {
  const rows = detectAnomalies([purchase(), purchase().cloneWith({ id: 'duplicate-peer' })]);
  expect(rows.every(row => row.anomalyTypes?.includes(AnomalyType.Duplicate))).toBe(true);
  useTransactionStore.setState({ transactions: rows });
  const original = rows[0];
  useTransactionStore.getState().editTransaction(original, { ...savedEditOf(original), ...changed });
  for (const row of useTransactionStore.getState().transactions) {
    expect(row.isAnomaly).not.toBe(true);
    expect(row.anomalyTypes).toBeUndefined();
    expect(row.anomalyDetails).toBeUndefined();
  }
  await useTransactionStore.persist.rehydrate();
  expect(useTransactionStore.getState().transactions.every(row => !row.isAnomaly)).toBe(true);
  expect(useTransactionStore.getState().transactions.map(row => row.id)).toEqual(rows.map(row => row.id));
});

function dismissedPair() {
  return detectAnomalies([purchase(), purchase().cloneWith({ id: 'duplicate-peer' })])
    .map(row => row.cloneWith({ anomalyDismissed: true }));
}

it('a category-only edit preserves dismissals on an unchanged duplicate pair', () => {
  const rows = dismissedPair();
  useTransactionStore.setState({ transactions: rows });
  useTransactionStore.getState().editTransaction(rows[0], { ...savedEditOf(rows[0]), category: 'groceries' });
  for (const row of useTransactionStore.getState().transactions) {
    expect(row.anomalyTypes).toEqual([AnomalyType.Duplicate]);
    expect(row.anomalyDismissed).toBe(true);
    expect(row.anomalyDetails?.duplicateOf).toBe(row.id === rows[0].id ? rows[1].id : rows[0].id);
  }
});

it('flag actions accept their current snapshot but reject old Undo after a saved edit', () => {
  const rows = detectAnomalies([purchase(), purchase().cloneWith({ id: 'duplicate-peer' })]);
  useTransactionStore.setState({ transactions: rows });
  useTransactionStore.getState().dismissAnomaly(rows[0].id, rows[0]);
  const dismissed = useTransactionStore.getState().transactions[0];
  useTransactionStore.getState().restoreAnomaly(dismissed.id, dismissed);
  const restored = useTransactionStore.getState().transactions[0];
  useTransactionStore.getState().editTransaction(restored, { ...savedEditOf(restored), description: 'SYNTHETIC.SHOP' });
  const before = useTransactionStore.getState().transactions;
  expect(before[0].anomalyTypes).toEqual([AnomalyType.Duplicate]);
  expect(() => useTransactionStore.getState().dismissAnomaly(restored.id, restored)).toThrow(/Reopen its flag/);
  expect(useTransactionStore.getState().transactions).toBe(before);
  expect(before[0].anomalyDismissed).toBe(false);
});

it('an old review-flag action cannot acknowledge newer transaction state', () => {
  const original = purchase().cloneWith({ reviewReasons: ['low_confidence'] });
  useTransactionStore.setState({ transactions: [original] });
  useTransactionStore.getState().editTransaction(original, { ...savedEditOf(original), amount: 1500 });
  expect(() => useTransactionStore.getState().setReviewFlagDismissed(original.id, true, original)).toThrow(/Reopen its flag/);
  expect(useTransactionStore.getState().transactions[0].reviewReasons).toEqual(['low_confidence']);
});

it.each(['amount', 'date', 'description'] as const)('reactivates dismissed duplicate warnings when supporting %s changes but they still match', field => {
  const rows = dismissedPair();
  useTransactionStore.setState({ transactions: rows });
  const next = rows.map(row => row.cloneWith(field === 'amount' ? { amount: 1200 }
    : field === 'date' ? { date: '2025-11-11T00:00:00.000Z' } : { description: 'SYNTHETIC.SHOP' }));
  useTransactionStore.getState().replaceTransactions(next);
  for (const row of useTransactionStore.getState().transactions) {
    expect(row.anomalyTypes).toEqual([AnomalyType.Duplicate]);
    expect(row.anomalyDismissed).toBe(false);
  }
});

it('an unrelated edit does not reactivate a dismissed duplicate pair', () => {
  const rows = [...dismissedPair(), purchase().cloneWith({ id: 'unrelated', description: 'SEPARATE PHARMACY', date: '2025-11-25T00:00:00Z' })];
  useTransactionStore.setState({ transactions: rows });
  useTransactionStore.getState().editTransaction(rows[2], { ...savedEditOf(rows[2]), amount: 500 });
  expect(useTransactionStore.getState().transactions.slice(0, 2).every(row => row.anomalyDismissed)).toBe(true);
});

it('clears obsolete dismissal state so a later new duplicate is active', () => {
  const rows = dismissedPair();
  useTransactionStore.setState({ transactions: rows });
  useTransactionStore.getState().editTransaction(rows[0], { ...savedEditOf(rows[0]), amount: 1500 });
  const separated = useTransactionStore.getState().transactions;
  expect(separated.every(row => row.anomalyDismissed === undefined)).toBe(true);
  useTransactionStore.getState().editTransaction(separated[0], { ...savedEditOf(separated[0]), amount: 1000 });
  expect(useTransactionStore.getState().transactions.every(row => row.isAnomaly && !row.anomalyDismissed)).toBe(true);
});

it('changing one frequency member removes the obsolete warning from all peers', () => {
  const rows = detectAnomalies([0, 1, 2].map(index => purchase().cloneWith({ id: `frequency-${index}`, amount: 100 + index * 100 })));
  expect(rows.every(row => row.anomalyTypes?.includes(AnomalyType.UnusualFrequency))).toBe(true);
  useTransactionStore.setState({ transactions: rows });
  useTransactionStore.getState().editTransaction(rows[0], { ...savedEditOf(rows[0]), date: new Date(2025, 10, 25) });
  expect(useTransactionStore.getState().transactions.every(row => !row.isAnomaly)).toBe(true);
});

it('a changed frequency group reactivates the warning even if the count stays the same', () => {
  const rows = detectAnomalies([0, 1, 2].map(index => purchase().cloneWith({ id: `frequency-${index}`, amount: 100 + index * 100 })))
    .map(row => row.cloneWith({ anomalyDismissed: true }));
  useTransactionStore.setState({ transactions: rows });
  const replacement = rows[2].cloneWith({ id: 'new-frequency-member' });
  useTransactionStore.getState().replaceTransactions([rows[0], rows[1], replacement]);
  for (const row of useTransactionStore.getState().transactions) {
    expect(row.anomalyDetails?.frequencyCount).toBe(3);
    expect(row.anomalyDismissed).toBe(false);
  }
});

it.each(['per-type', 'legacy-whole-row'] as const)(
  'a saved description correction keeps the same frequency warning dismissed (%s)', dismissalStyle => {
    const description = 'SAV HOLDINGS GROUP, INC. 8885808790';
    const rows = detectAnomalies([0, 1, 2, 3].map(index => purchase().cloneWith({
      id: `same-${index}`, description, amount: 848.45,
    })));
    expect(rows.every(row => row.anomalyTypes?.includes(AnomalyType.Duplicate) &&
      row.anomalyTypes?.includes(AnomalyType.UnusualFrequency))).toBe(true);
    const dismissed = rows.map(row => row.id === 'same-0'
      ? row.cloneWith(dismissalStyle === 'per-type'
        ? { dismissedAnomalyTypes: [AnomalyType.UnusualFrequency] }
        : { anomalyDismissed: true }) : row);
    useTransactionStore.setState({ transactions: dismissed });

    useTransactionStore.getState().editTransaction(dismissed[0], {
      ...savedEditOf(dismissed[0]), description: 'SAV HOLDINGS GROUP, INC. 9999999999',
    });
    const after = useTransactionStore.getState().transactions;
    expect(after[0].anomalyTypes).toContain(AnomalyType.UnusualFrequency);
    expect(after[0].anomalyTypes).not.toContain(AnomalyType.Duplicate);
    expect(activeAnomalyTypes(after[0])).not.toContain(AnomalyType.UnusualFrequency);
    expect(after.slice(1).every(row => row.anomalyTypes?.includes(AnomalyType.Duplicate))).toBe(true);
    expect(after.slice(1).every(row => row.anomalyDetails?.duplicateOf !== 'same-0')).toBe(true);
  },
);

it.each(['manual', 'rule', 'ai'] as const)('a %s category edit refreshes category amount warnings', kind => {
  const normal = Array.from({ length: 10 }, (_, index) => purchase().cloneWith({ id: `normal-${index}`,
    description: `NORMAL SHOP ${index}`, amount: 100 + index }));
  const rows = detectAnomalies([...normal, purchase().cloneWith({ id: 'outlier', description: 'UNIQUE LARGE PURCHASE', amount: 10000 })]);
  const large = rows[rows.length - 1];
  expect(large.anomalyTypes).toEqual([AnomalyType.HighAmount]);
  useTransactionStore.setState({ transactions: rows });
  if (kind === 'manual') {
    useTransactionStore.getState().editTransaction(large, { ...savedEditOf(large), category: 'groceries' });
  } else {
    const results = applyCategorizationResults([large], [{ id: large.id, source: kind,
      category: 'groceries', transactionSubType: 'purchase', confidence: 0.95 }]);
    useTransactionStore.getState().replaceTransactions(mergeRecategorizedTransactions(rows, results, [large]).transactions);
  }
  expect(useTransactionStore.getState().transactions.find(row => row.id === large.id)?.toJSON())
    .toMatchObject({ category: 'groceries', categorizedBy: kind });
  expect(useTransactionStore.getState().transactions.find(row => row.id === large.id)?.isAnomaly).not.toBe(true);
  expect(useTransactionStore.getState().transactions.slice(0, 10).every(row => !row.isAnomaly)).toBe(true);
});

it.each(['update', 'delete'] as const)('the %s store path refreshes affected peers', method => {
  const rows = dismissedPair();
  useTransactionStore.setState({ transactions: rows });
  if (method === 'delete') useTransactionStore.getState().deleteTransaction(rows[0].id);
  else useTransactionStore.getState().editTransaction(rows[0], { ...savedEditOf(rows[0]), amount: 1500 });
  expect(useTransactionStore.getState().transactions.every(row => !row.isAnomaly && row.anomalyDismissed === undefined)).toBe(true);
});

it('a failed save restores both source values and every peer flag without teaching a rule', () => {
  const rows = dismissedPair();
  useTransactionStore.setState({ transactions: rows });
  const storedBefore = localStorage.getItem('transaction-storage');
  const normalWrite = Storage.prototype.setItem;
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, key, value) {
    if (this === localStorage && key === 'transaction-storage') throw new DOMException('Quota boundary', 'QuotaExceededError');
    return normalWrite.call(this, key, value);
  });
  try {
    expect(() => useTransactionStore.getState().editTransaction(rows[0], { ...savedEditOf(rows[0]), amount: 1500 }))
      .toThrow(/previous values were restored/);
    expect(useTransactionStore.getState().transactions).toBe(rows);
    expect(localStorage.getItem('transaction-storage')).toBe(storedBefore);
    expect(useMerchantRuleStore.getState().rules).toEqual([]);
  } finally { write.mockRestore(); }
});

it('a card refund corrected to bill payment changes spending by exactly its amount, preserving every non-editable field', () => {
  const original = purchase().cloneWith({ sourceType: SourceType.CreditCard, type: TransactionType.Credit,
    transactionSubType: 'refund', category: 'other', statementId: 'original-statement', cardIssuer: 'Example',
    cardLastFour: '1234', originalText: 'ORIGINAL NARRATION', sourceFileHash: 'original-hash', sourceLine: 8,
    originalAmount: 12, originalCurrency: { code: 'USD', symbol: '$', name: 'US Dollar' }, isInternational: true,
    categoryConfidence: 0.4, classificationIssue: { kind: 'unresolved', message: 'Old explanation' } });
  const before = original.toJSON();
  const result = buildSavedTransactionEdit(original, { ...savedEditOf(original), transactionSubType: 'debt', category: 'cc_bill_payment' });
  expect(original.toJSON()).toEqual(before);
  expect(result.transaction.toJSON()).toEqual({ ...before, transactionSubType: 'debt', category: 'cc_bill_payment',
    categorizedBy: CategorizedBy.Manual, categoryConfidence: undefined, classificationIssue: undefined });
  expect(computeFlowMetrics([original], period).spend).toBe(-1000);
  expect(computeFlowMetrics([result.transaction], period)).toMatchObject({ spend: 0, ncf: 0, income: 0 });
});

it('a bank purchase corrected to bill payment retains bank outflow without counting spending', () => {
  const original = purchase();
  const result = buildSavedTransactionEdit(original, { ...savedEditOf(original), transactionSubType: 'debt', category: 'cc_bill_payment' });
  expect(computeFlowMetrics([result.transaction], period)).toMatchObject({ spend: 0, outflow: 1000, debtPayments: 1000, ncf: -1000 });
});

it.each<Partial<SavedTransactionEdit>>([
  { amount: NaN }, { amount: Infinity }, { amount: -1 }, { description: '   ' },
  { date: new Date(NaN) }, { date: new Date(2099, 0, 1) },
  { transactionSubType: undefined }, { category: '' }, { category: 'cc_bill_payment' },
  { type: TransactionType.Credit }, { dismissedReviewReasons: ['subtype_inferred'] },
  { dismissedReviewReasons: ['low_confidence'] },
])('rejects invalid complete edit %o before mutating rows or rules', invalid => {
  const original = purchase();
  useTransactionStore.setState({ transactions: [original] });
  const before = original.toJSON();
  expect(() => useTransactionStore.getState().editTransaction(original, { ...savedEditOf(original), ...invalid })).toThrow();
  expect(useTransactionStore.getState().transactions).toEqual([original]);
  expect(original.toJSON()).toEqual(before);
  expect(useMerchantRuleStore.getState().rules).toEqual([]);
});

it('clears resolved hard classification issues but keeps each unacknowledged advisory', () => {
  const original = purchase().cloneWith({ reviewReasons: ['subtype_inferred', 'invalid_subtype_category', 'source_line_missing', 'fingerprint_collision', 'low_confidence'] });
  const result = buildSavedTransactionEdit(original, { ...savedEditOf(original), category: 'groceries' });
  expect(result.transaction.reviewReasons).toEqual(['source_line_missing', 'fingerprint_collision', 'low_confidence']);
  expect(result.transaction.categorizedBy).toBe(CategorizedBy.Manual);
});

it('an empty edit cannot acknowledge review notes; the flag action acknowledges/restores them without editing fields', () => {
  const original = purchase().cloneWith({ reviewReasons: ['source_line_missing', 'fingerprint_collision'], verificationConfidence: 0.65 });
  useTransactionStore.setState({ transactions: [original] });
  const store = useTransactionStore.getState();
  store.editTransaction(original, { ...savedEditOf(original), dismissedReviewReasons: ['source_line_missing'] });
  expect(useTransactionStore.getState().transactions[0]).toBe(original);
  store.setReviewFlagDismissed(original.id, true);
  const updated = useTransactionStore.getState().transactions[0];
  expect(updated.reviewReasons).toEqual([]);
  expect(updated.dismissedReviewReasons).toEqual(['source_line_missing', 'fingerprint_collision']);
  const restored = Transaction.fromJSON(JSON.parse(JSON.stringify(updated.toJSON())));
  expect(restored.dismissedReviewReasons).toEqual(['source_line_missing', 'fingerprint_collision']);
  expect(restored.sourceLine).toBeUndefined();
  expect(restored.verificationConfidence).toBe(0.65);
  expect(useTransactionStore.getState().getTransactionsNeedingReview()).toHaveLength(0);
  useTransactionStore.getState().setReviewFlagDismissed(updated.id, false);
  expect(useTransactionStore.getState().transactions[0].reviewReasons).toEqual(['source_line_missing', 'fingerprint_collision']);
  expect(useMerchantRuleStore.getState().rules).toEqual([]);
});

it('editing source-compared fields clears stale verification, not classification provenance or anomaly decisions', () => {
  const original = purchase().cloneWith({ categoryConfidence: 0.8, verificationConfidence: 0.9,
    categorizedBy: CategorizedBy.AI, reviewReasons: ['low_confidence'], isAnomaly: true, anomalyDismissed: true });
  const result = buildSavedTransactionEdit(original, { ...savedEditOf(original), amount: 50.25 });
  expect(result.transaction.verificationConfidence).toBeUndefined();
  expect(result.transaction.categoryConfidence).toBe(0.8);
  expect(result.transaction.categorizedBy).toBe(CategorizedBy.AI);
  expect(result.transaction.reviewReasons).toEqual(['low_confidence']);
  expect(result.transaction.anomalyDismissed).toBe(true);
});

it('a no-op save retains the same row and causes no merchant confirmations', () => {
  const original = purchase();
  useTransactionStore.setState({ transactions: [original] });
  expect(useTransactionStore.getState().editTransaction(original, savedEditOf(original))).toEqual({ changed: false });
  expect(useTransactionStore.getState().transactions[0]).toBe(original);
  expect(useMerchantRuleStore.getState().rules).toEqual([]);
});

it('retains the manual category and one merchant confirmation after reload and an unchanged save', async () => {
  const original = purchase().cloneWith({ category: 'shopping', categorizedBy: CategorizedBy.AI });
  useTransactionStore.setState({ transactions: [original] });
  expect(useTransactionStore.getState().editTransaction(original, { ...savedEditOf(original), category: 'groceries' }))
    .toEqual({ changed: true });
  await useTransactionStore.persist.rehydrate();
  await useMerchantRuleStore.persist.rehydrate();
  const updated = useTransactionStore.getState().transactions[0];
  expect(updated.category.id).toBe('groceries');
  expect(updated.categorizedBy).toBe(CategorizedBy.Manual);
  expect(useTransactionStore.getState().transactions).toHaveLength(1);
  expect(useMerchantRuleStore.getState().rules).toMatchObject([{ activeCategoryId: 'groceries', totalConfirmations: 1 }]);
  expect(useTransactionStore.getState().editTransaction(updated, savedEditOf(updated))).toEqual({ changed: false });
  expect(useMerchantRuleStore.getState().rules[0].totalConfirmations).toBe(1);
});

it('rejects a purchase labelled as a card bill payment without saving it or teaching a rule', () => {
  const original = purchase().cloneWith({ category: 'shopping' });
  const before = original.toJSON();
  useTransactionStore.setState({ transactions: [original] });
  const ledger = localStorage.getItem('transaction-storage');
  const rules = localStorage.getItem('merchant-rule-storage');

  expect(() => useTransactionStore.getState().editTransaction(original, {
    ...savedEditOf(original), category: 'cc_bill_payment',
  })).toThrow(/permitted/);

  expect(useTransactionStore.getState().transactions.map(row => row.toJSON())).toEqual([before]);
  expect(useMerchantRuleStore.getState().rules).toEqual([]);
  expect(localStorage.getItem('transaction-storage')).toBe(ledger);
  expect(localStorage.getItem('merchant-rule-storage')).toBe(rules);
});

it('missing and changed rows reject stale drafts without reverting the newer row', () => {
  const original = purchase();
  expect(() => useTransactionStore.getState().editTransaction(original, savedEditOf(original))).toThrow(/no longer exists/);
  const newer = original.cloneWith({ description: 'A newer correction' });
  useTransactionStore.setState({ transactions: [newer] });
  expect(() => useTransactionStore.getState().editTransaction(original, { ...savedEditOf(original), amount: 200 })).toThrow(/changed while/);
  expect(useTransactionStore.getState().transactions[0]).toBe(newer);
});

it.each(['cc_bill_payment', 'nonexistent_category_xyz'])('rejects category %s without changing the row or teaching a rule', category => {
  const original = purchase();
  useTransactionStore.setState({ transactions: [original] });
  const before = localStorage.getItem('transaction-storage');
  expect(() => useTransactionStore.getState().editTransaction(original, { ...savedEditOf(original), category })).toThrow(/category/i);
  expect(localStorage.getItem('transaction-storage')).toBe(before);
  expect(useTransactionStore.getState().transactions[0]).toBe(original);
  expect(useMerchantRuleStore.getState().rules).toEqual([]);
});

it('newly active reasons resurface even if the same advisory had previously been acknowledged', () => {
  const original = purchase().cloneWith({ reviewReasons: [], dismissedReviewReasons: ['low_confidence'] });
  const flagged = original.cloneWith({ reviewReasons: ['low_confidence'] });
  expect(flagged.reviewReasons).toEqual(['low_confidence']);
  expect(flagged.dismissedReviewReasons).toEqual([]);
});
