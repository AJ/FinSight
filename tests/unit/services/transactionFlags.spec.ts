import { beforeEach, expect, it } from 'vitest';
import { savedEditOf } from '@tests/unit/savedEditOf';
import { detectAnomalies } from '@/lib/anomaly/detector';
import { makeTransaction } from '@tests/unit/factories';
import { activeAnomalyTypes, buildReviewFlagChange, clearImportDuplicateFinding, duplicateConcernIsActive, hasActiveAnomaly } from '@/lib/review/reviewReasons';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useMerchantRuleStore } from '@/lib/store/merchantRuleStore';
import { Transaction } from '@/models/Transaction';
import { AnomalyType } from '@/models/AnomalyType';

const row = () => makeTransaction({ id: 'flagged', date: '2025-11-10', amount: 340,
  description: 'Synthetic saved transaction', transactionSubType: 'purchase',
  reviewReasons: ['source_line_missing', 'fingerprint_collision'], isAnomaly: true,
  anomalyTypes: [AnomalyType.Duplicate], categoryConfidence: 0.6 })
  .cloneWith({ category: 'groceries', verificationConfidence: 0.7 });

beforeEach(() => {
  useTransactionStore.setState({ transactions: [], bankSummaries: [] });
  useMerchantRuleStore.setState({ rules: [] });
});

it('one action dismisses/restores the whole review flag without altering financial/provenance fields', () => {
  const original = row();
  const dismissed = buildReviewFlagChange(original, true);
  expect(dismissed.toJSON()).toEqual({ ...original.toJSON(),
    reviewReasons: [], dismissedReviewReasons: ['source_line_missing', 'fingerprint_collision'] });
  expect(original.reviewReasons).toEqual(['source_line_missing', 'fingerprint_collision']);
  const restored = buildReviewFlagChange(dismissed, false);
  expect(restored.toJSON()).toEqual(original.toJSON());
});

it('cannot dismiss actual invalid fields, including when accompanied by advisory notes', () => {
  const original = row().cloneWith({ category: 'fees', reviewReasons: ['invalid_subtype_category', 'source_line_missing'] });
  expect(() => buildReviewFlagChange(original, true)).toThrow('Correct this transaction');
  expect(original.reviewReasons).toEqual(['invalid_subtype_category', 'source_line_missing']);
  expect(original.categoryConfidence).toBe(0.6);
});

it('rejects stale/missing reminders and no-ops repeated dismissal or restoration', () => {
  const original = row();
  expect(() => buildReviewFlagChange(original.cloneWith({ reviewReasons: [] }), true)).toThrow('no longer present');
  expect(buildReviewFlagChange(original, false)).toBe(original);
  const dismissed = buildReviewFlagChange(original, true);
  expect(buildReviewFlagChange(dismissed, true)).toBe(dismissed);
});

it('acknowledges a valid saved classification explicitly through the flag and restores it across serialization', () => {
  const original = row().cloneWith({ reviewReasons: ['classification_unresolved', 'subtype_inferred', 'source_line_missing'] });
  const before = original.toJSON();
  const dismissed = buildReviewFlagChange(original, true);
  expect(dismissed.toJSON()).toEqual({ ...before, reviewReasons: [],
    dismissedReviewReasons: ['classification_unresolved', 'subtype_inferred', 'source_line_missing'] });
  const restoredFromStorage = Transaction.fromJSON(JSON.parse(JSON.stringify(dismissed.toJSON())));
  expect(restoredFromStorage.dismissedReviewReasons).toEqual(dismissed.dismissedReviewReasons);
  expect(buildReviewFlagChange(restoredFromStorage, false).toJSON()).toEqual(before);
  expect(original.toJSON()).toEqual(before);
});

it('new invalidity overrides a prior acknowledgement and a new active reason overrides its dismissal', () => {
  const original = row().cloneWith({ reviewReasons: ['subtype_inferred'] });
  const dismissed = buildReviewFlagChange(original, true);
  const newlyInvalid = dismissed.cloneWith({ category: 'fees', reviewReasons: ['subtype_inferred'] });
  expect(newlyInvalid.dismissedReviewReasons).not.toContain('subtype_inferred');
  expect(() => buildReviewFlagChange(newlyInvalid, true)).toThrow('Correct this transaction');
});

it('store actions preserve other reminders, anomaly status, accounting and rules across round-trip', () => {
  const original = row();
  useTransactionStore.setState({ transactions: [original] });
  useTransactionStore.getState().setReviewFlagDismissed(original.id, true);
  useTransactionStore.getState().dismissAnomaly(original.id);
  const current = useTransactionStore.getState().transactions[0];
  expect(Transaction.fromJSON(current.toJSON()).toJSON()).toEqual(current.toJSON());
  expect(current).toMatchObject({ amount: 340, verificationConfidence: 0.7, categoryConfidence: 0.6,
    anomalyDismissed: true, reviewReasons: [], dismissedReviewReasons: ['source_line_missing', 'fingerprint_collision'] });
  expect(useMerchantRuleStore.getState().rules).toEqual([]);
  useTransactionStore.getState().setReviewFlagDismissed(original.id, false);
  expect(useTransactionStore.getState().transactions[0].anomalyDismissed).toBe(true);
  useTransactionStore.getState().restoreAnomaly(original.id);
  expect(useTransactionStore.getState().transactions[0].reviewReasons).toContain('source_line_missing');
});

it('rejects removed rows for dismiss and restore instead of reporting success', () => {
  const store = useTransactionStore.getState();
  expect(() => store.setReviewFlagDismissed('missing', true)).toThrow('no longer exists');
  expect(() => store.dismissAnomaly('missing')).toThrow('no longer present');
  expect(() => store.restoreAnomaly('missing')).toThrow('no longer present');
});

it('handles a partially dismissed legacy flag with one complete dismissal and restoration', () => {
  const original = row().cloneWith({ reviewReasons: ['fingerprint_collision'], dismissedReviewReasons: ['source_line_missing'] });
  const dismissed = buildReviewFlagChange(original, true);
  expect(dismissed.reviewReasons).toEqual([]);
  expect(new Set(dismissed.dismissedReviewReasons)).toEqual(new Set(['source_line_missing', 'fingerprint_collision']));
  const restored = buildReviewFlagChange(dismissed, false);
  expect(new Set(restored.reviewReasons)).toEqual(new Set(['source_line_missing', 'fingerprint_collision']));
  expect(restored.dismissedReviewReasons).toEqual([]);
});

it('acknowledges the saved duplicate without dismissing unrelated findings', () => {
  const original = row().cloneWith({
    reviewReasons: ['low_confidence'],
    anomalyTypes: [AnomalyType.Duplicate, AnomalyType.HighAmount],
    anomalyDetails: { duplicateOf: 'another-row', amountDeviation: 4 },
  });
  useTransactionStore.setState({ transactions: [original] });
  useTransactionStore.getState().setDuplicateConcernDismissed(original.id, true, original);
  const saved = Transaction.fromJSON(useTransactionStore.getState().transactions[0].toJSON());
  expect(saved.reviewReasons).toEqual(['low_confidence']);
  expect(saved.dismissedReviewReasons).not.toContain('fingerprint_collision');
  expect(activeAnomalyTypes(saved)).toEqual([AnomalyType.HighAmount]);
  expect(hasActiveAnomaly(saved)).toBe(true);
  expect(duplicateConcernIsActive(saved)).toBe(false);
  expect(saved.amount).toBe(original.amount);
  expect(saved.anomalyDetails?.duplicateOf).toBe('another-row');

  useTransactionStore.setState({ transactions: [saved] });
  useTransactionStore.getState().setDuplicateConcernDismissed(saved.id, false, saved);
  const restored = useTransactionStore.getState().transactions[0];
  expect(restored.reviewReasons).toEqual(['low_confidence']);
  expect(activeAnomalyTypes(restored)).toEqual([AnomalyType.Duplicate, AnomalyType.HighAmount]);
  expect(() => useTransactionStore.getState().setDuplicateConcernDismissed(restored.id, true, saved))
    .toThrow('This transaction changed');
});

it('saved Review and other Anomaly controls leave the duplicate concern alone', () => {
  const original = row().cloneWith({
    reviewReasons: ['low_confidence'],
    anomalyTypes: [AnomalyType.Duplicate, AnomalyType.HighAmount],
  });
  useTransactionStore.setState({ transactions: [original] });
  useTransactionStore.getState().setReviewFlagDismissed(original.id, true, original);
  const reviewed = useTransactionStore.getState().transactions[0];
  expect(reviewed.reviewReasons).toEqual([]);
  useTransactionStore.getState().dismissAnomaly(original.id, reviewed, true);
  const dismissed = useTransactionStore.getState().transactions[0];
  expect(activeAnomalyTypes(dismissed)).toEqual([AnomalyType.Duplicate]);
  expect(duplicateConcernIsActive(dismissed)).toBe(true);
  useTransactionStore.getState().setDuplicateConcernDismissed(original.id, true, dismissed);
  const fullyAcknowledged = useTransactionStore.getState().transactions[0];
  expect(hasActiveAnomaly(fullyAcknowledged)).toBe(false);
  expect(fullyAcknowledged.dismissedReviewReasons).toEqual(['low_confidence']);
});

it('editing a saved row retains its duplicate acknowledgement', () => {
  const first = row().cloneWith({ reviewReasons: [] });
  const pair = detectAnomalies([first, first.cloneWith({ id: 'peer' })]);
  useTransactionStore.setState({ transactions: pair });
  useTransactionStore.getState().setDuplicateConcernDismissed(first.id, true, pair[0]);
  const acknowledged = useTransactionStore.getState().transactions[0];
  useTransactionStore.getState().editTransaction(acknowledged, { ...savedEditOf(acknowledged), category: 'shopping' });
  expect(useTransactionStore.getState().transactions[0].category.id).toBe('shopping');
  const edited = useTransactionStore.getState().transactions[0];
  expect(edited.dismissedAnomalyTypes).toEqual([AnomalyType.Duplicate]);
  expect(edited.dismissedReviewReasons).not.toContain('fingerprint_collision');
  expect(duplicateConcernIsActive(edited)).toBe(false);
});

it('removes an import-only duplicate finding without changing other review reasons', () => {
  const original = row().cloneWith({ reviewReasons: ['fingerprint_collision', 'low_confidence'],
    dismissedReviewReasons: ['source_line_missing'] });
  const saved = clearImportDuplicateFinding(original);
  expect(saved.reviewReasons).toEqual(['low_confidence']);
  expect(saved.dismissedReviewReasons).toEqual(['source_line_missing']);
  expect(clearImportDuplicateFinding(saved)).toBe(saved);
});
