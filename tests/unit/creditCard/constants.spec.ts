import { describe, it, expect } from 'vitest';
import { getAPRForIssuer, MONTHS_IN_YEAR } from '@/lib/creditCard/constants';

describe('getAPRForIssuer', () => {
  it('finds exact match for HDFC', () => {
    expect(getAPRForIssuer('HDFC Bank')).toBe(0.408);
  });

  it('finds partial match', () => {
    expect(getAPRForIssuer('HDFC')).toBe(0.408);
    expect(getAPRForIssuer('ICICI')).toBe(0.42);
  });

  it('returns default for unknown issuer', () => {
    expect(getAPRForIssuer('Unknown Bank')).toBe(0.408);
  });

  it('prefers extracted APR if provided', () => {
    expect(getAPRForIssuer('HDFC Bank', 0.50)).toBe(0.50);
  });
  it('preserves a reported zero APR and does not trust non-finite rates', () => {
    expect(getAPRForIssuer('HDFC Bank', 0)).toBe(0);
    expect(getAPRForIssuer('HDFC Bank', Infinity)).toBe(0.408);
  });
});

describe('constants', () => {
  it('MONTHS_IN_YEAR is 12', () => {
    expect(MONTHS_IN_YEAR).toBe(12);
  });

  it('uses the issuer estimate only when a reported rate cannot be used', () => {
    for (const invalid of [NaN, -0.01, Infinity]) expect(getAPRForIssuer('ICICI Bank', invalid)).toBe(0.42);
    expect(getAPRForIssuer('ICICI Bank', 0)).toBe(0);
    expect(getAPRForIssuer('constructor')).toBe(0.408);
    expect(getAPRForIssuer(null, 0.13)).toBe(0.13);
  });
});
