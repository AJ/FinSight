import { describe, it, expect } from 'vitest';
import { TRANSACTION_SUB_TYPES, DEBIT_SUB_TYPES, CREDIT_SUB_TYPES } from '@/models/Transaction';

describe('TRANSACTION_SUB_TYPES', () => {
  it('allows Investment in both directions without adding another subtype', () => {
    expect(DEBIT_SUB_TYPES).toContain('investment');
    expect(CREDIT_SUB_TYPES).toContain('investment');
  });

  it('includes investment subType', () => {
    expect(TRANSACTION_SUB_TYPES).toContain('investment');
  });

  it('includes debt subType (consolidated from debt + bill_payment)', () => {
    expect(TRANSACTION_SUB_TYPES).toContain('debt');
  });

  it('includes refund subType (consolidated from refund + reversal + reimbursement)', () => {
    expect(TRANSACTION_SUB_TYPES).toContain('refund');
  });

  it('preserves all canonical subTypes (spec §4, 12 values)', () => {
    const expected = [
      'purchase', 'bank_charge', 'charge', 'refund', 'income',
      'interest', 'rewards', 'withdrawal', 'debt',
      'investment', 'self_transfer', 'adjustment',
    ];
    expect(TRANSACTION_SUB_TYPES).toHaveLength(12);
    for (const sub of expected) {
      expect(TRANSACTION_SUB_TYPES).toContain(sub);
    }
  });
});
