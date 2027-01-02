import { describe, it, expect } from 'vitest';
import { parseLLMJsonResponse } from '@/lib/utils/llm-response-parser';
import {
  CC_SUMMARY_SCHEMA,
  CC_REWARDS_SCHEMA,
  BANK_SUMMARY_SCHEMA,
  CC_TRANSACTIONS_SCHEMA,
  BANK_TRANSACTIONS_SCHEMA,
  TYPE_DETECTION_SCHEMA,
} from '@/lib/parsers/prompts';
import type { JSONSchema } from '@/lib/llm/types';

// These schemas describe requests. The model can still respond with other
// fields or malformed values. Runtime acceptance needs separate tests.

function propertiesOf(schema: JSONSchema): Record<string, JSONSchema> {
  return schema.properties ?? {};
}

describe('extraction schema metadata', () => {
  it.each([BANK_TRANSACTIONS_SCHEMA, CC_TRANSACTIONS_SCHEMA])('documents source evidence and nullable merchants', schema => {
    const fields = schema.properties?.transactions?.items?.properties;
    expect(fields?.sourceDateText?.type).toEqual(['string', 'null']);
    expect(fields?.sourceLine?.type).toEqual(['number', 'null']);
    expect(fields?.merchant?.type).toEqual(['string', 'null']);
  });

  it('retains the label and timing of point changes and expiry', () => {
    const fields = CC_REWARDS_SCHEMA.properties?.rewardPoints?.properties;
    expect(fields?.changes?.items?.required).toEqual(['label', 'points']);
    expect(fields?.expiry?.items?.required).toEqual(['label', 'points', 'date', 'days', 'basis']);
    expect(fields?.expiry?.items?.properties?.basis?.enum).toEqual(['in', 'within', 'unspecified']);
  });
  it('CC transactions schema covers the extracted-transaction fields (D1: no subtype at extraction)', () => {
    const txn = propertiesOf(CC_TRANSACTIONS_SCHEMA).transactions?.items?.properties ?? {};
    // transactionSubType is intentionally absent — extraction emits type only; the
    // classification pass owns subtype.
    for (const f of [
      'date', 'description', 'amount', 'type', 'reasoning',
      'localCurrency', 'isInternationalTransaction', 'originalCurrency', 'originalAmount',
      'confidence',
    ]) {
      expect(txn[f], `missing ${f}`).toBeDefined();
    }
    expect(txn.transactionSubType).toBeUndefined();
  });

  it('bank transactions schema covers balance', () => {
    const txn = propertiesOf(BANK_TRANSACTIONS_SCHEMA).transactions?.items?.properties ?? {};
    expect(txn.balance).toBeDefined();
  });

  it('bank summary schema includes the reported closing-balance date alongside summary amounts', () => {
    expect(new Set(Object.keys(propertiesOf(BANK_SUMMARY_SCHEMA)))).toEqual(
      new Set([
        'statementDate', 'statementPeriodStart', 'statementPeriodEnd', 'accountNumber',
        'accountHolderName', 'bankName', 'accountType', 'openingBalance', 'closingBalance', 'closingBalanceDate',
      ]),
    );
  });

  it('cc summary schema defines the prompt-output fields', () => {
    const fields = new Set(Object.keys(propertiesOf(CC_SUMMARY_SCHEMA)));
    for (const f of [
      'previousBalanceCandidates', 'totalDue', 'minimumDue', 'creditLimit',
      'previousBalance', 'paymentsReceived', 'purchasesAndCharges', 'cashbackEarned',
    ]) {
      expect(fields.has(f), `missing ${f}`).toBe(true);
    }
  });

  it('transaction schemas declare the four extraction keys as required', () => {
    // Transactions: the parser treats a row as usable with date/description/amount/type;
    // the schema requires exactly those — never more (e.g. never `reasoning` or `balance`).
    expect(CC_TRANSACTIONS_SCHEMA.properties?.transactions?.items?.required).toEqual([
      'date', 'description', 'amount', 'type',
    ]);
    expect(BANK_TRANSACTIONS_SCHEMA.properties?.transactions?.items?.required).toEqual([
      'date', 'description', 'amount', 'type',
    ]);
    // Type detection: only the discriminating pair is mandatory.
    expect(TYPE_DETECTION_SCHEMA.required).toEqual(['type', 'confidence']);
  });
});

// JSON decoding below does not validate financial rows. Runtime validation is covered
// by validationEngine, numericBoundary and extractedFieldsBoundary suites.
describe('schema example payloads decode through the JSON response decoder', () => {
  it('cc transactions round-trip', () => {
    const sample = JSON.stringify({
      transactions: [{ date: '2024-01-01', description: 'x', amount: 10, type: 'debit' }],
      _debug: { totalCount: 1, droppedTransactions: [] },
    });
    const parsed = parseLLMJsonResponse<{ transactions: unknown[] }>(sample);
    expect(parsed.transactions).toHaveLength(1);
  });

  it('type detection round-trip', () => {
    const parsed = parseLLMJsonResponse<{ type: string }>(
      JSON.stringify({ type: 'bank', confidence: 0.9 }),
    );
    expect(parsed.type).toBe('bank');
  });

  it('rewards round-trip with nulls', () => {
    const parsed = parseLLMJsonResponse<{ rewardPoints: { earned: number } }>(
      JSON.stringify({
        cashback: null,
        rewardPoints: { opening: null, earned: 10, redeemed: null, closing: 10 },
      }),
    );
    expect(parsed.rewardPoints.earned).toBe(10);
  });

  it('bank summary round-trip with all keys present (null when absent)', () => {
    const parsed = parseLLMJsonResponse<{ closingBalance: number | null }>(
      JSON.stringify({
        statementDate: '2024-01-31', statementPeriodStart: '2024-01-01',
        statementPeriodEnd: '2024-01-31', accountNumber: '123', accountHolderName: null,
        bankName: null, accountType: null, openingBalance: null, closingBalance: 500, closingBalanceDate: null,
      }),
    );
    expect(parsed.closingBalance).toBe(500);
  });
});
