import { describe, it, expect } from 'vitest';
import {
  countReviewReasons,
  REVIEW_REASONS, HARD_REASONS, isBlocking,
  hasHardReason, reviewFlagsAfterClassification, updateReviewFlags,
  sortedForDisplay, DISPLAY_ORDER, topReason,
  type ReviewReason,
} from '@/lib/review/reviewReasons';

describe('active review-reason counts', () => {
  it('counts rows once per reason, excludes dismissed reasons, and sorts frequency before severity', () => {
    const rows = [
      { reviewReasons: ['low_confidence', 'low_confidence', 'subtype_inferred'] as ReviewReason[] },
      { reviewReasons: ['low_confidence', 'date_interpretation_uncertain'] as ReviewReason[] },
      { reviewReasons: [] as ReviewReason[], dismissedReviewReasons: ['fingerprint_collision'] },
    ];
    expect(countReviewReasons(rows)).toEqual([
      { reason: 'low_confidence', count: 2 }, { reason: 'subtype_inferred', count: 1 },
      { reason: 'date_interpretation_uncertain', count: 1 },
    ]);
    expect(rows[0].reviewReasons).toHaveLength(3);
  });
  it('uses display order for ties regardless of row/reason order, without zero-count entries', () => {
    const rows = [{ reviewReasons: ['fingerprint_collision', 'source_line_missing', 'date_interpretation_uncertain'] as ReviewReason[] }];
    expect(countReviewReasons(rows).map(item => item.reason)).toEqual(['date_interpretation_uncertain', 'source_line_missing', 'fingerprint_collision']);
    expect(countReviewReasons([])).toEqual([]);
    expect(countReviewReasons([{ reviewReasons: [] }])).toEqual([]);
  });
});

describe('review-reason severity table (spec §6)', () => {
  it('registers the verification advisories alongside the other review reasons', () => {
    expect(Object.keys(REVIEW_REASONS).sort()).toEqual([
      'amount_unconfirmed',
      'classification_unresolved',
      'date_interpretation_uncertain',
      'date_unchecked',
      'description_unconfirmed',
      'fingerprint_collision',
      'invalid_subtype_category',
      'low_confidence',
      'missing_or_invalid_field',
      'possible_direction_mismatch',
      'self_transfer_unresolved',
      'source_line_missing',
      'subtype_direction_mismatch',
      'subtype_inferred',
    ]);
  });

  // Amended 2026-07-10 (spec §6.1/§6.2): subtype_inferred moved advisory→hard (A1);
  // fingerprint_collision moved hard→advisory, provisional (A2). The hard set is the
  // 6 user-actionable reasons; advisories are the 3 that flag but do not block.
  it('hard set is the 5 user-actionable reasons (amended 2026-07-10)', () => {
    expect(HARD_REASONS).toEqual(new Set([
      'classification_unresolved',
      'missing_or_invalid_field',
      'self_transfer_unresolved',
      'invalid_subtype_category',
      'subtype_direction_mismatch',
      'subtype_inferred',
    ]));
  });

  it('isBlocking reflects the amended split', () => {
    expect(isBlocking('subtype_inferred')).toBe(true);        // was advisory (A1)
    expect(isBlocking('fingerprint_collision')).toBe(false);  // was hard (A2)
    expect(isBlocking('low_confidence')).toBe(false);
    expect(isBlocking(null)).toBe(false);
  });

  it('every reason carries severity + label + hint + a short action', () => {
    for (const def of Object.values(REVIEW_REASONS)) {
      expect(['hard', 'advisory']).toContain(def.severity);
      expect(def.label.length).toBeGreaterThan(0);
      expect(def.hint.length).toBeGreaterThan(0);
      // Action is the row-marker pill text — short, so it renders consistently.
      expect(def.action.length).toBeGreaterThan(0);
      expect(def.action.length).toBeLessThanOrEqual(20);
    }
  });

  it('topReason returns the highest-priority reason, or null when clean', () => {
    expect(topReason([])).toBe(null);
    // A hard reason outranks an advisory regardless of input order.
    expect(topReason(['low_confidence', 'subtype_inferred'])).toBe('subtype_inferred');
    // Among advisories, DISPLAY_ORDER decides (low_confidence < fingerprint_collision).
    expect(topReason(['fingerprint_collision', 'low_confidence']))
      .toBe('low_confidence');
  });

  it('type-checks: a known reason is assignable to ReviewReason', () => {
    const r: ReviewReason = 'low_confidence';
    expect(r).toBe('low_confidence');
  });
});

// List model (spec §6.4): a row carries ALL its reasons at once. The helpers
// treat the array as a set; order is display-only.
describe('review-reason list helpers (spec §6.4)', () => {
  it('hasHardReason is true for a row carrying both a hard and an advisory', () => {
    // The case the single-field model could not express (spec §6.4):
    // a row can be subtype_inferred (hard) AND low_confidence (advisory) at once.
    expect(hasHardReason(['subtype_inferred', 'low_confidence'])).toBe(true);
    expect(hasHardReason(['low_confidence', 'fingerprint_collision'])).toBe(false);
    expect(hasHardReason([])).toBe(false);
  });

  it('preserves dismissed findings on recheck and drops their acknowledgements when cleared', () => {
    const state = { reviewReasons: ['low_confidence'] as ReviewReason[],
      dismissedReviewReasons: ['fingerprint_collision'] as ReviewReason[] };
    expect(updateReviewFlags(state, { add: ['low_confidence', 'fingerprint_collision'] })).toEqual(state);
    expect(updateReviewFlags(state, { clear: ['fingerprint_collision'] })).toEqual({
      reviewReasons: ['low_confidence'], dismissedReviewReasons: [],
    });
    expect(state.dismissedReviewReasons).toEqual(['fingerprint_collision']);
  });

  it('reopens a classification finding only when the classification changes', () => {
    const state = { reviewReasons: [], dismissedReviewReasons: ['self_transfer_unresolved', 'fingerprint_collision'] as ReviewReason[] };
    const finding = { inferred: false, selfTransfer: true, invalidCombination: false };
    expect(reviewFlagsAfterClassification(state, { ...finding, changed: false })).toEqual(state);
    expect(reviewFlagsAfterClassification(state, { ...finding, changed: true })).toEqual({
      reviewReasons: ['self_transfer_unresolved'], dismissedReviewReasons: ['fingerprint_collision'],
    });
  });

  it('sortedForDisplay follows the §6.3 order regardless of input order', () => {
    // Input deliberately out of order, mixing hard and advisory.
    const out = sortedForDisplay([
      'low_confidence',
      'self_transfer_unresolved',
      'missing_or_invalid_field',
      'subtype_inferred',
    ]);
    expect(out).toEqual([
      'missing_or_invalid_field',
      'subtype_inferred',
      'self_transfer_unresolved',
      'low_confidence',
    ]);
  });

  it('DISPLAY_ORDER lists all reasons with hard before advisory', () => {
    expect([...DISPLAY_ORDER].sort()).toEqual(Object.keys(REVIEW_REASONS).sort());
    expect(isBlocking('date_interpretation_uncertain')).toBe(false);
    expect(isBlocking('date_unchecked')).toBe(false);
    expect(isBlocking('possible_direction_mismatch')).toBe(false);
    const firstAdvisory = DISPLAY_ORDER.findIndex((r) => !HARD_REASONS.has(r));
    // Every hard reason precedes the first advisory in the spec's order.
    for (let i = 0; i < firstAdvisory; i++) {
      expect(HARD_REASONS.has(DISPLAY_ORDER[i])).toBe(true);
    }
    expect([...DISPLAY_ORDER].sort()).toEqual(Object.keys(REVIEW_REASONS).sort());
  });
});

describe('source_line_missing', () => {
  it('is registered as advisory', () => {
    expect(REVIEW_REASONS.source_line_missing.severity).toBe('advisory');
  });

  it('is not blocking', () => {
    expect(isBlocking('source_line_missing')).toBe(false);
  });

  it('appears in DISPLAY_ORDER', () => {
    expect(DISPLAY_ORDER).toContain('source_line_missing');
  });
});
