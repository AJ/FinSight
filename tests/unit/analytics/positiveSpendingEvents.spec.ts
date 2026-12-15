import { expect, it } from 'vitest';
import { calculateCategoryStats } from '@/lib/anomaly/categoryStats';
import { spendingEvents } from './spendingEventFixture';

it('keeps the five grocery purchases in anomaly statistics despite a full refund', () => {
  expect(calculateCategoryStats(spendingEvents())['INR:groceries']).toMatchObject({ count: 5, mean: 300 });
});
