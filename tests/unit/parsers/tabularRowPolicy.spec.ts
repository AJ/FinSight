import { describe, expect, it } from 'vitest';
import { parseTabularAmounts } from '@/lib/parsers/tabularAmounts';
import { detectColumns } from '@/lib/parsers/columnDetection';
import { isBlankOrRepeatedHeader, isExplicitZeroMovement } from '@/lib/parsers/tabularRowPolicy';

describe('conservative tabular row policy', () => {
  const mapping = detectColumns(['Date', 'Description', 'Debit', 'Credit']);
  it('ignores only blank records or exact repeated headers, never guesses at summaries', () => {
    expect(isBlankOrRepeatedHeader({ Date: '', Description: ' ', Debit: '', Credit: '' }, mapping)).toBe(true);
    expect(isBlankOrRepeatedHeader({ Date: 'Date', Description: 'Description', Debit: 'Debit', Credit: 'Credit' }, mapping)).toBe(true);
    expect(isBlankOrRepeatedHeader({ Date: '', Description: 'Closing Balance', Debit: 500, Credit: '' }, mapping)).toBe(false);
    expect(isBlankOrRepeatedHeader({ Date: '', Description: 'Total', Debit: 500, Credit: '' }, mapping)).toBe(false);
    expect(isBlankOrRepeatedHeader({ Date: 'Date', Description: 'Actual merchant', Debit: 500, Credit: '' }, mapping)).toBe(false);
  });

  it.each([
    { debit: 0, credit: '', ignored: true }, { debit: '0.00', credit: '-', ignored: true },
    { debit: '-0', credit: 0, ignored: true }, { debit: '', credit: '', ignored: false },
    { debit: null, credit: undefined, ignored: false }, { debit: 0, credit: 'broken', ignored: false },
    { debit: 0, credit: 10, ignored: false }, { debit: 0, credit: '0abc', ignored: false },
  ])('zero-only movement debit=$debit credit=$credit ignored=$ignored', ({ debit, credit, ignored }) => {
    const parsed = parseTabularAmounts({ Debit: debit, Credit: credit }, mapping);
    if (credit === 'broken' || credit === '0abc') {
      expect(parsed.ok).toBe(false);
      return;
    }
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(isExplicitZeroMovement(parsed.values)).toBe(ignored);
  });

  it('applies the same distinction to amount-only and single-direction mappings', () => {
    for (const field of ['Amount', 'Debit', 'Credit']) {
      const single = detectColumns(['Date', 'Description', field]);
      const zero = parseTabularAmounts({ [field]: '0.00' }, single);
      const missing = parseTabularAmounts({ [field]: '' }, single);
      expect(zero.ok && isExplicitZeroMovement(zero.values)).toBe(true);
      expect(missing.ok && !isExplicitZeroMovement(missing.values)).toBe(true);
      expect(parseTabularAmounts({ [field]: '0abc' }, single).ok).toBe(false);
    }
  });
});
