import { describe, it, expect } from 'vitest';
import { hasHardReason, type ReviewReason } from '@/lib/review/reviewReasons';

// The review-page commit gate is `pendingTransactions.some((t) => hasHardReason(t.reviewReasons))`.
// This pins the predicate over the reason lists the page actually sees, independent of the
// Transaction class — no factory or `as any` needed.
// Page and final-write prevention are exercised by reviewGating and real finalizer tests.
describe('hard-reason predicate over reason lists', () => {
  it('recognizes classification_unresolved as a hard reason', () => {
    expect([['classification_unresolved'] as ReviewReason[]].some(hasHardReason)).toBe(true);
    expect([[] as ReviewReason[]].some(hasHardReason)).toBe(false);
  });

  it('blocks when any transaction carries a hard reason', () => {
    const lists: ReviewReason[][] = [
      ['low_confidence'],
      ['low_confidence', 'self_transfer_unresolved'], // self_transfer_unresolved is hard
    ];
    expect(lists.some(hasHardReason)).toBe(true);
  });

  it('does NOT block when only advisory reasons are present', () => {
    const lists: ReviewReason[][] = [
      ['low_confidence'],
      ['low_confidence', 'fingerprint_collision'], // both advisory (fingerprint_collision → A2)
      [],
    ];
    expect(lists.some(hasHardReason)).toBe(false);
  });

  it('does NOT block when every list is empty (all clean)', () => {
    expect([[], []].some(hasHardReason)).toBe(false);
  });
});
