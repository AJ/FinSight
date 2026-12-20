import { describe, it, expect } from 'vitest';
import { formatCurrency, formatBilledAmount, getCurrencyByCode } from '@/lib/currencyFormatter';
import { getLocaleForCurrency } from '@/lib/parsers/currencyDetector';

import { currencyScale, minorUnits, sumCurrency, createCurrencyDecimalFormatter } from '@/lib/currencyPrecision';

const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const USD = { code: 'USD', symbol: '$', name: 'US Dollar' };
const CAD = { code: 'CAD', symbol: 'C$', name: 'Canadian Dollar' };
const JPY = { code: 'JPY', symbol: '¥', name: 'Japanese Yen' };
const KRW = { code: 'KRW', symbol: '₩', name: 'South Korean Won' };

describe('formatCurrency', () => {
  it('displays all three decimal places for KWD instead of concealing a budget unit', () => {
    const kwd = { code: 'KWD', symbol: 'KD', name: 'Kuwaiti Dinar' };
    const formatter = new Intl.NumberFormat(getLocaleForCurrency('KWD'), {
      style: 'currency', currency: 'KWD', minimumFractionDigits: 3, maximumFractionDigits: 3,
    });
    expect(formatCurrency(0.001, kwd)).toBe(formatter.format(0.001));
    expect(formatCurrency(12.345, kwd)).toBe(formatter.format(12.345));
  });
  it.each([null, undefined, NaN, Infinity])('does not display unknown amount %s as currency zero', amount => {
    expect(formatCurrency(amount, INR)).toBe('Not available');
    expect(formatCurrency(amount, USD)).toBe('Not available');
  });
  it('formats whole amount with INR (no decimals for whole numbers)', () => {
    expect(formatCurrency(1299, INR)).toBe('₹1,299');
  });

  it('formats decimal amount with INR', () => {
    expect(formatCurrency(1299.50, INR)).toBe('₹1,299.50');
  });

  it('formats whole amount with USD', () => {
    expect(formatCurrency(1299, USD)).toBe('$1,299');
  });

  it('shows negative sign for negative amounts with showSign=true', () => {
    // formatCurrency uses Math.abs for formatting, then applies sign when showSign=true
    expect(formatCurrency(-500, INR, true)).toBe('-₹500');
  });

  it('hides negative sign for negative amounts with showSign=false', () => {
    expect(formatCurrency(-500, INR, false)).toBe('₹500');
  });

  it('formats zero amount', () => {
    expect(formatCurrency(0, INR)).toBe('₹0');
  });

  it('formats no-decimal currency (JPY) without decimals', () => {
    const result = formatCurrency(1500, JPY);
    // Symbol varies by platform (fullwidth/halfwidth), verify numeric output with no decimals
    expect(result).toContain('1,500');
    expect(result).not.toContain('1,500.');
  });

  it('formats no-decimal currency (KRW) without decimals', () => {
    const result = formatCurrency(25000, KRW);
    expect(result).toContain('25,000');
    expect(result).not.toContain('25,000.');
  });

  it('rounds decimals for no-decimal currencies', () => {
    const result = formatCurrency(1500.99, JPY);
    // 1500.99 should round to 1,501 with no decimal part
    expect(result).toContain('1,501');
    expect(result).not.toContain('1,501.');
  });
});

describe('getCurrencyByCode', () => {
  it('finds INR', () => {
    const result = getCurrencyByCode('INR');
    expect(result?.code).toBe('INR');
    expect(result?.symbol).toBe('₹');
  });

  it('returns undefined for unknown code', () => {
    expect(getCurrencyByCode('XYZ')).toBeUndefined();
  });
});

describe('formatBilledAmount', () => {
  it('uses the billed currency and identifies non-base currencies that share a symbol', () => {
    expect(formatBilledAmount(-25, USD, INR)).toBe('-$25 USD');
    expect(formatBilledAmount(-25, CAD, INR)).toBe('-$25 CAD');
  });

  it('keeps the existing base-currency display and optional sign behavior', () => {
    expect(formatBilledAmount(-319.51, INR, INR)).toBe('-₹319.51');
    expect(formatBilledAmount(-25, USD, INR, false)).toBe('$25 USD');
  });

});

describe('display and spending totals', () => {
  it.each([
    ['INR', 1.005, 101, '1.01'],
    ['INR', 0.29, 29, '0.29'],
    ['INR', 1.0049999999999997, 100, '1.00'],
    ['JPY', 12.5, 13, '13'],
    ['JPY', 12.49, 12, '12'],
    ['KWD', 1.0005, 1001, '1.001'],
    ['KWD', 1.00049, 1000, '1.000'],
  ] as const)('rounds both signs of %s %s consistently', (code, value, units, decimal) => {
    const currency = getCurrencyByCode(code)!;
    const scale = currencyScale(code);
    const plain = createCurrencyDecimalFormatter(code);
    expect(minorUnits(value, scale)).toBe(units);
    expect(minorUnits(-value, scale)).toBe(-units);
    expect(plain(value)).toBe(decimal);
    expect(plain(-value)).toBe('-' + decimal);
    expect(formatCurrency(value, currency)).toBe(formatCurrency(units / scale, currency));
    expect(formatCurrency(-value, currency)).toBe('-' + formatCurrency(units / scale, currency));
  });

  it('rounds each entry before summing and cancels mirrored refunds', () => {
    expect(sumCurrency([0.29, -0.28, -0.01], 'INR', v => v)).toBe(0);
    expect(sumCurrency([1.005, 1.005], 'INR', v => v)).toBe(2.02);
    expect(sumCurrency([1.005, -1.01], 'INR', v => v)).toBe(0);
  });

  it.each([0, -0, -0.004, 0.004, 0.3 - 0.1 - 0.2, -1e-7])('shows unsigned zero for %s', value => {
    expect(formatBilledAmount(value, INR, INR)).toBe('₹0');
    expect(createCurrencyDecimalFormatter('INR')(value)).toBe('0.00');
    expect(minorUnits(value, 100)).toBe(0);
  });

  it('keeps debit and credit signs when rounding crosses a unit boundary', () => {
    expect(formatBilledAmount(-1.999, INR, INR)).toBe('-₹2');
    expect(formatBilledAmount(1.999, INR, INR)).toBe('₹2');
    expect(formatBilledAmount(-0.005, INR, INR)).toBe('-₹0.01');
    expect(formatBilledAmount(0.005, INR, INR)).toBe('₹0.01');
  });

  it('keeps precision and currency distinct when alternating between cached displays', () => {
    for (let pass = 0; pass < 2; pass++) {
      expect(formatCurrency(25.5, INR)).toBe('₹25.50');
      expect(formatCurrency(25.5, JPY)).toContain('26');
      expect(formatCurrency(25, USD)).toBe('$25');
      expect(formatCurrency(25.5, USD)).toBe('$25.50');
      expect(createCurrencyDecimalFormatter('KWD')(25.5)).toBe('25.500');
    }
  });

  it('compares canonical codes without changing saved currencies', () => {
    const billed = Object.freeze({ ...USD, code: ' usd ' });
    expect(formatBilledAmount(25, billed, INR)).toBe('$25 USD');
    expect(formatBilledAmount(25, billed, { ...USD, code: 'usd' })).toBe('$25');
    expect(formatBilledAmount(25, USD, { ...USD, code: ' USD ' })).toBe('$25');
  });
});

describe('formatCurrency — casing consistency', () => {
  it('formats correctly with lowercase currency code via getCurrencyByCode', () => {
    // Simulate what Transaction.fromExtracted does: normalize to uppercase first
    const normalized = getCurrencyByCode('usd')!;
    expect(normalized.code).toBe('USD');
    const result = formatCurrency(100, normalized);
    expect(result).toBe('$100');
  });

  it('getLocaleForCurrency resolves lowercase code correctly', () => {
    // This is the path formatCurrency takes internally via getLocaleForCurrency
    expect(getLocaleForCurrency('jpy')).not.toBe('en-US');
    expect(getLocaleForCurrency('jpy')).toBe(getLocaleForCurrency('JPY'));
  });

  it('rounds yen to whole units after normalization', () => {
    const jpy = getCurrencyByCode('jpy')!;
    const result = formatCurrency(1500.99, jpy);
    expect(result).toContain('1,501');
    expect(result).not.toContain('1,501.');
  });
});

describe('formatCurrency — Intl fallback', () => {
  it('falls back to symbol + toLocaleString for invalid currency code', () => {
    const fake = { code: 'FAKE', symbol: 'F$', name: 'Fake Currency' };
    const result = formatCurrency(1000, fake);
    // Intl.NumberFormat throws for 'FAKE', so fallback path produces "F$" + formatted number
    expect(result).toContain('F$');
    expect(result).toContain('1,000');
  });

  it('falls back with decimal amount for invalid currency code', () => {
    const fake = { code: 'FAKE', symbol: 'F$', name: 'Fake Currency' };
    const result = formatCurrency(1000.50, fake);
    expect(result).toContain('F$');
    expect(result).toContain('1,000.5');
  });
});
