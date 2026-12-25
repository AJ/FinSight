import { TRANSACTION_SUB_TYPES, normalizeTransactionSubType, type ClassificationIssue } from '@/models/Transaction';
import { categoriesFor, isValidCombo } from '@/lib/classification/subtypeCategories';
import { TransactionType } from '@/models/TransactionType';
import type { JSONSchema } from '@/lib/llm/types';
import type { CategorizationResult, CategorizationTransactionInput } from './types';
import { normalizeCategoryId } from './prompts';

export const MAX_CLASSIFICATION_REASON_LENGTH = 240;

/** Every requested ID is required, with combinations drawn from the shared authority. */
export function buildCategorizationSchema(batch: CategorizationTransactionInput[]): JSONSchema {
  const properties = Object.fromEntries(batch.map(row => {
    const direction = row.type === 'credit' ? TransactionType.Credit : TransactionType.Debit;
    const branches: JSONSchema[] = TRANSACTION_SUB_TYPES.flatMap(subtype => {
      const categories = categoriesFor(subtype, direction, row.sourceType);
      return categories.length ? [{
        type: 'object', properties: {
          classificationStatus: { type: 'string', enum: ['resolved'] },
          transactionSubType: { type: 'string', enum: [subtype] },
          category: { type: 'string', enum: categories.map(category => category.id) },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
        }, required: ['classificationStatus', 'transactionSubType', 'category', 'confidence'],
        additionalProperties: false,
      }] : [];
    });
    branches.push({ type: 'object', properties: {
      classificationStatus: { type: 'string', enum: ['unresolved'] },
      reason: { type: 'string', minLength: 1, maxLength: MAX_CLASSIFICATION_REASON_LENGTH },
    }, required: ['classificationStatus', 'reason'], additionalProperties: false });
    return [row.id, { anyOf: branches }];
  }));
  return { type: 'object', properties, required: batch.map(row => row.id), additionalProperties: false };
}

/** JSON.parse alone would silently keep the last occurrence of a repeated object key. */
function ambiguousEntries(text: string): Set<string> {
  const tokens = text.match(/"(?:\\.|[^"\\])*"|[{}\[\]:,]/g) ?? [];
  let depth = 0;
  let id = '';
  const fields = new Set<string>();
  const seen = new Set<string>(), duplicates = new Set<string>();
  tokens.forEach((token, index) => {
    if (token === '{' || token === '[') depth++;
    else if (token === '}' || token === ']') depth--;
    else if (depth <= 2 && token.startsWith('"') && tokens[index + 1] === ':') {
      const key: string = JSON.parse(token);
      if (depth === 1) {
        id = key;
        if (seen.has(id)) duplicates.add(id);
        seen.add(id);
        fields.clear();
      } else {
        if (fields.has(key)) duplicates.add(id);
        fields.add(key);
      }
    }
  });
  return duplicates;
}

export function validateCategorizationBatchResponse(text: string, batch: CategorizationTransactionInput[]): {
  results: Map<string, CategorizationResult>; issues: Map<string, ClassificationIssue>;
} {
  const results = new Map<string, CategorizationResult>();
  const issues = new Map<string, ClassificationIssue>();
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch {
    return { results, issues: new Map(batch.map(row => [row.id, { kind: 'invalid', message: 'The classification response was not valid JSON.' }])) };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { results, issues: new Map(batch.map(row => [row.id, { kind: 'invalid', message: 'The classification response had an invalid structure.' }])) };
  }
  const duplicates = ambiguousEntries(text);
  const entries = new Map<string, unknown>(Object.entries(parsed));
  for (const { id, type, sourceType } of batch) {
    if (!entries.has(id)) {
      issues.set(id, { kind: 'omitted', message: 'No classification returned for this transaction.' });
      continue;
    }
    if (duplicates.has(id)) {
      issues.set(id, { kind: 'invalid', message: 'Multiple values returned for the same transaction or classification field.' });
      continue;
    }
    const entry = entries.get(id);
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      // Count fields as well as checking their types. An additional id, even a
      // matching one, would introduce a second way to identify this row.
      const fields = Object.keys(entry).length;
      const { classificationStatus, reason, category, transactionSubType, confidence } = entry as Record<string, unknown>;
      if (fields === 2 && classificationStatus === 'unresolved' && typeof reason === 'string' &&
          reason.trim() && reason.length <= MAX_CLASSIFICATION_REASON_LENGTH) {
        results.set(id, { id, classificationStatus, reason: reason.trim(), source: 'ai' });
        continue;
      }
      if (fields === 4 && classificationStatus === 'resolved' && typeof transactionSubType === 'string' &&
          typeof category === 'string' && typeof confidence === 'number' && confidence >= 0 && confidence <= 1) {
        const subtype = normalizeTransactionSubType(transactionSubType);
        const categoryId = normalizeCategoryId(category);
        const direction = type === 'credit' ? TransactionType.Credit : TransactionType.Debit;
        if (subtype && categoryId && isValidCombo(subtype, categoryId, direction, sourceType)) {
          results.set(id, { id, classificationStatus, transactionSubType: subtype, category: categoryId, confidence, source: 'ai' });
          continue;
        }
      }
    }
    issues.set(id, { kind: 'invalid', message: 'The returned classification was incomplete or not permitted for this transaction.' });
  }
  return { results, issues };
}
