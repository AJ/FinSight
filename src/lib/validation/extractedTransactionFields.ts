import { normalizeTransactionType, type TransactionType } from '@/models/TransactionType';

type ExtractedFieldsResult =
  | { ok: true; type: TransactionType; confidence: number | undefined }
  | { ok: false; errors: string[] };

/** Required extraction fields shared by validation, merging and model construction. */
export function checkExtractedTransactionFields(value: unknown): ExtractedFieldsResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, errors: ['transaction must be an object'] };
  }
  const fields = value as Record<string, unknown>;
  const type = normalizeTransactionType(fields.type, { allowLegacyAliases: false });
  const errors: string[] = [];
  if (type === null) errors.push('type must be "debit" or "credit"');
  if (typeof fields.description !== 'string' || fields.description.trim() === '') {
    errors.push('description must be a nonblank string');
  }
  for (const key of ['localCurrency', 'originalCurrency'] as const) {
    if (fields[key] != null && typeof fields[key] !== 'string') {
      errors.push(`${key} must be text or null`);
    }
  }
  if (fields.isInternationalTransaction != null && typeof fields.isInternationalTransaction !== 'boolean') {
    errors.push('isInternationalTransaction must be a boolean or null');
  }
  if (errors.length || type === null) return { ok: false, errors };
  // An optional score cannot disqualify a transaction. Never guess a percentage scale.
  const score = fields.confidence;
  const confidence = typeof score === 'number' && score >= 0 && score <= 1 ? score : undefined;
  return { ok: true, type, confidence };
}
