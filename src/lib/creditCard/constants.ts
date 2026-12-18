/**
 * Credit Card Bill Analyzer - Constants
 *
 * Issuer APR fallbacks are hardcoded estimates, historically India-specific,
 * not authoritative issuer policies. They are live fallbacks when a valid
 * recorded APR is missing; projection displays must label them as assumed.
 * Current minimum payments come from statements, never from this module.
 */

// Default APR by issuer (as decimal, e.g., 0.408 = 40.8%)
export const DEFAULT_APR_BY_ISSUER: Record<string, number> = {
  'HDFC Bank': 0.408,
  'ICICI Bank': 0.42,
  'Axis Bank': 0.396,
  'SBI Card': 0.432,
  'Kotak': 0.42,
  'American Express': 0.36,
  'Citibank': 0.378,
  'Standard Chartered': 0.396,
  'HSBC': 0.408,
  'RBL Bank': 0.42,
  'Yes Bank': 0.42,
  'IndusInd': 0.396,
  'default': 0.408,
};

// Interest calculation constants
export const MONTHS_IN_YEAR = 12;

/**
 * Get APR for an issuer with fallback
 */
export function getAPRForIssuer(issuer: unknown, extractedAPR?: number): number {
  if (extractedAPR !== undefined && Number.isFinite(extractedAPR) && extractedAPR >= 0) {
    return extractedAPR;
  }

  // Older saved extraction data is not proof of a valid identity string.
  if (typeof issuer !== 'string' || issuer.trim() === '') return DEFAULT_APR_BY_ISSUER.default;
  // Try exact match first
  if (Object.hasOwn(DEFAULT_APR_BY_ISSUER, issuer)) {
    return DEFAULT_APR_BY_ISSUER[issuer];
  }

  // Try partial match
  const partialMatch = Object.keys(DEFAULT_APR_BY_ISSUER).find((key) =>
    issuer.toLowerCase().includes(key.toLowerCase()) ||
    key.toLowerCase().includes(issuer.toLowerCase())
  );

  if (partialMatch && partialMatch !== 'default') {
    return DEFAULT_APR_BY_ISSUER[partialMatch];
  }

  return DEFAULT_APR_BY_ISSUER.default;
}
