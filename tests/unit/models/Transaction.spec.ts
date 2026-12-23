import { describe, it, expect } from 'vitest';
import { Transaction, TransactionType, Category, SourceType, CategorizedBy } from '@/types';
import { formatSubType, TRANSACTION_SUB_TYPES } from '@/models/Transaction';
import { rolesOf } from '@/lib/analytics';
import { AnomalyType } from '@/models/AnomalyType';
import type { TransactionJSON } from '@/models/Transaction';
import '@/lib/categorization/categories';

function makeCategory(id: string, budgetable = true): Category {
  return new Category(id, id, budgetable);
}

const USD = { code: 'USD', symbol: '$', name: 'US Dollar' };
const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };

describe('explicit transaction currency', () => {
  it('round-trips original date text and dismissed uncertainty without backfilling old records', () => {
    const row = Transaction.fromExtracted({ date: '2025-07-04', sourceDateText: '04/07/2025',
      description: 'Date metadata test', amount: 12, type: 'debit' }, INR, SourceType.Bank)
      .cloneWith({ transactionSubType: 'purchase', reviewReasons: [], dismissedReviewReasons: ['date_interpretation_uncertain'] });
    const reloaded = Transaction.fromJSON(JSON.parse(JSON.stringify(row.toJSON())));
    expect(reloaded.sourceDateText).toBe('04/07/2025');
    expect(reloaded.cloneWith({ amount: 13 }).dismissedReviewReasons).toEqual(['date_interpretation_uncertain']);
    expect(reloaded.cloneWith({ amount: 13 }).sourceDateText).toBe('04/07/2025');
    const legacy = Transaction.fromExtracted({ date: '2025-07-04', description: 'Legacy', amount: 1, type: 'debit' }, INR, SourceType.Bank);
    expect(legacy.sourceDateText).toBeUndefined();
    expect(legacy.reviewReasons).not.toContain('date_interpretation_uncertain');
  });
  it('rejects construction without a currency instead of silently choosing INR', () => {
    expect(() => new Transaction('1', new Date(), 'T', 100, TransactionType.Debit, makeCategory('food')))
      .toThrow('Transaction currency is required');
  });

  it('keeps explicit currency and all other values through fallback restoration and cloning', () => {
    const json = {
      id: 'currency', date: '2025-01-15T00:00:00.000Z', description: 'Purchase', amount: 42,
      type: TransactionType.Debit, category: 'groceries', localCurrency: INR,
      transactionSubType: 'purchase' as const, reviewReasons: [], isInternational: false,
    };
    const restored = Transaction.fromJSON(json, USD);
    expect(JSON.parse(JSON.stringify(restored))).toStrictEqual(json);
    expect(restored.cloneWith({ description: 'Edited' }).localCurrency).toEqual(INR);
  });
});

describe('Transaction.fromExtracted', () => {
  const inrCurrency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };

  it.each([SourceType.Bank, SourceType.CreditCard])('preserves extracted merchant and full description through %s serialization and cloning', (source) => {
    const input = { date: '2025-05-10', description: 'APPLETON HOTEL REF:123456',
      merchant: '  APPLETON   HOTEL  ', amount: 100, type: 'debit' as const };
    const transaction = Transaction.fromExtracted(input, inrCurrency, source);
    for (const restored of [transaction, Transaction.fromJSON(transaction.toJSON()),
      transaction.cloneWith({ category: 'travel' })]) {
      expect(restored.merchant).toBe('APPLETON HOTEL');
      expect(restored.description).toBe(input.description);
      expect(restored.amount).toBe(100);
      expect(restored.sourceType).toBe(source);
    }
  });

  it.each([undefined, null, '', '   '])('keeps absent merchant %s optional without losing a transaction', merchant => {
    const transaction = Transaction.fromExtracted({ date: '2025-05-10', description: 'Account charge',
      merchant, amount: 20, type: 'debit' }, inrCurrency, SourceType.Bank);
    expect(transaction.merchant).toBeUndefined();
    expect(transaction.description).toBe('Account charge');
    expect(transaction.reviewReasons).not.toContain('classification_unresolved');
  });

  it('creates with UUID', () => {
    const txn = Transaction.fromExtracted({
      date: '2024-01-15', description: 'Test', amount: 100, type: 'debit',
      balance: null, localCurrency: 'INR', confidence: 0.9,
    }, inrCurrency, SourceType.Bank);
    expect(txn.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/i);
  });

  it('parses date string', () => {
    const txn = Transaction.fromExtracted({
      date: '2024-01-15', description: 'Test', amount: 100, type: 'debit',
      balance: null, localCurrency: 'INR', confidence: 0.9,
    }, inrCurrency, SourceType.Bank);
    expect(txn.date).toEqual(new Date(2024, 0, 15));
  });

  it('stores absolute amount', () => {
    const txn = Transaction.fromExtracted({
      date: '2024-01-15', description: 'Test', amount: -1299, type: 'debit',
      balance: null, localCurrency: 'INR', confidence: 0.9,
    }, inrCurrency, SourceType.Bank);
    expect(txn.amount).toBe(1299);
  });

  it('maps credit type', () => {
    const txn = Transaction.fromExtracted({
      date: '2024-01-15', description: 'Test', amount: 100, type: 'credit',
      balance: null, localCurrency: 'INR', confidence: 0.9,
    }, inrCurrency, SourceType.Bank);
    expect(txn.type).toBe(TransactionType.Credit);
  });

  it('maps debit type', () => {
    const txn = Transaction.fromExtracted({
      date: '2024-01-15', description: 'Test', amount: 100, type: 'debit',
      balance: null, localCurrency: 'INR', confidence: 0.9,
    }, inrCurrency, SourceType.Bank);
    expect(txn.type).toBe(TransactionType.Debit);
  });

  it('defaults category to other', () => {
    const txn = Transaction.fromExtracted({
      date: '2024-01-15', description: 'Test', amount: 100, type: 'debit',
      balance: null, localCurrency: 'INR', confidence: 0.9,
    }, inrCurrency, SourceType.Bank);
    expect(txn.category.id).toBe('other');
  });

  it('uses an explicitly inferred placeholder rather than accepting the extracted subtype', () => {
    // Whatever the extraction LLM returned for transactionSubType, fromExtracted ignores it.
    // The classification pass is the sole subtype authority and sets it later.
    const txn = Transaction.fromExtracted({
      date: '2024-01-15', description: 'Test', amount: 100, type: 'debit',
      balance: null, localCurrency: 'INR', transactionSubType: 'payment', confidence: 0.9,
    }, inrCurrency, SourceType.Bank);
    expect(txn.transactionSubType).toBe('purchase');
    expect(txn.reviewReasons).toContain('subtype_inferred');
  });

  it('does not confirm a canonical subtype supplied by extraction', () => {
    const txn = Transaction.fromExtracted({
      date: '2024-01-15', description: 'Test', amount: 100, type: 'debit',
      balance: null, localCurrency: 'INR', transactionSubType: 'purchase', confidence: 0.9,
    }, inrCurrency, SourceType.Bank);
    expect(txn.transactionSubType).toBe('purchase');
    expect(txn.reviewReasons).toContain('subtype_inferred');
  });

  it('sets sourceType', () => {
    const txn = Transaction.fromExtracted({
      date: '2024-01-15', description: 'Test', amount: 100, type: 'debit',
      balance: null, localCurrency: 'INR', confidence: 0.9,
    }, inrCurrency, SourceType.CreditCard);
    expect(txn.sourceType).toBe(SourceType.CreditCard);
  });

  it('uses settings currency when extracted has no localCurrency', () => {
    const txn = Transaction.fromExtracted({
      date: '2024-01-15', description: 'Test', amount: 100, type: 'debit',
      balance: null, localCurrency: null as unknown as string, confidence: 0.9,
    }, inrCurrency, SourceType.Bank);
    expect(txn.localCurrency).toEqual(inrCurrency);
  });

  it('uses extracted localCurrency when present', () => {
    const txn = Transaction.fromExtracted({
      date: '2024-01-15', description: 'Test', amount: 100, type: 'debit',
      balance: null, localCurrency: 'USD', confidence: 0.9,
    }, inrCurrency, SourceType.Bank);
    expect(txn.localCurrency.code).toBe('USD');
  });

  it('falls back to settingsCurrency for unrecognized currency code', () => {
    const txn = Transaction.fromExtracted({
      date: '2024-01-15', description: 'Test', amount: 100, type: 'debit',
      balance: null, localCurrency: 'ZZZ', confidence: 0.9,
    }, inrCurrency, SourceType.Bank);
    expect(txn.localCurrency).toEqual(inrCurrency);
  });

  it('normalizes lowercase currency code to uppercase', () => {
    const txn = Transaction.fromExtracted({
      date: '2024-01-15', description: 'Test', amount: 100, type: 'debit',
      balance: null, localCurrency: 'usd', confidence: 0.9,
    }, inrCurrency, SourceType.Bank);
    expect(txn.localCurrency.code).toBe('USD');
    expect(txn.localCurrency.symbol).toBe('$');
  });

  it('normalizes mixed-case currency code to uppercase', () => {
    const txn = Transaction.fromExtracted({
      date: '2024-01-15', description: 'Test', amount: 100, type: 'debit',
      balance: null, localCurrency: 'GbP', confidence: 0.9,
    }, inrCurrency, SourceType.Bank);
    expect(txn.localCurrency.code).toBe('GBP');
  });

  it('preserves uppercase normalization for originalCurrency too', () => {
    const txn = Transaction.fromExtracted({
      date: '2024-01-15', description: 'Test', amount: 100, type: 'debit',
      balance: null, localCurrency: 'INR', originalCurrency: 'eur', originalAmount: 1.20,
      confidence: 0.9,
    }, inrCurrency, SourceType.Bank);
    expect(txn.originalCurrency?.code).toBe('EUR');
  });

  it('stores originalAmount for international transactions', () => {
    const txn = Transaction.fromExtracted({
      date: '2024-01-15', description: 'Test', amount: 100, type: 'debit',
      balance: null, localCurrency: 'INR', originalAmount: 1.20, confidence: 0.9,
    }, inrCurrency, SourceType.Bank);
    expect(txn.originalAmount).toBe(1.20);
  });

  it('sets isInternational from extracted flag', () => {
    const txn = Transaction.fromExtracted({
      date: '2024-01-15', description: 'Test', amount: 100, type: 'debit',
      balance: null, localCurrency: 'INR', isInternationalTransaction: true, confidence: 0.9,
    }, inrCurrency, SourceType.Bank);
    expect(txn.isInternational).toBe(true);
  });

  it('maps extracted confidence to llmConfidence when a subtype is present', () => {
    const txn = Transaction.fromExtracted({
      date: '2024-01-15', description: 'Test', amount: 100, type: 'debit',
      transactionSubType: 'purchase',
      balance: null, localCurrency: 'INR', confidence: 0.95,
    }, inrCurrency, SourceType.Bank);
    expect(txn.llmConfidence).toBe(0.95);
  });

  it('adds an inferred placeholder without changing extraction confidence', () => {
    // The inferred flag is independent of the model's extraction confidence.
    const txn = Transaction.fromExtracted({
      date: '2024-01-15', description: 'Test', amount: 100, type: 'debit',
      balance: null, localCurrency: 'INR', confidence: 0.95,
    }, inrCurrency, SourceType.Bank);
    expect(txn.transactionSubType).toBe('purchase');
    expect(txn.reviewReasons).toContain('subtype_inferred');
    expect(txn.llmConfidence).toBe(0.95); // the extraction pass confidence, not 0
  });

  it('stores extracted description as originalText', () => {
    const txn = Transaction.fromExtracted({
      date: '2024-01-15', description: 'AMAZON INDIA PVT LTD', amount: 500, type: 'debit',
      balance: null, localCurrency: 'INR', confidence: 0.9,
    }, inrCurrency, SourceType.Bank);
    expect(txn.originalText).toBe('AMAZON INDIA PVT LTD');
  });
});

describe('Debt subtype backward compatibility', () => {
  it.each(['debt_payment', 'payment', 'bill_payment', 'debt'])('restores %s without changing transaction data', legacySubtype => {
    for (const sourceType of [SourceType.Bank, SourceType.CreditCard]) {
      for (const type of [TransactionType.Debit, TransactionType.Credit]) {
        const original = Transaction.fromJSON({
          id: 'legacy-debt', date: '2025-06-01T00:00:00.000Z',
          description: 'Credit Card Payment', amount: 800, type,
          // Deliberately invalid combination: the rename must not silently repair the category.
          category: 'groceries', transactionSubType: 'purchase',
          sourceType, localCurrency: { code: 'USD', symbol: '$', name: 'US Dollar' },
          isInternational: false, categorizedBy: CategorizedBy.Manual,
          reviewReasons: ['invalid_subtype_category'], llmConfidence: 0.8,
          sourceFileHash: 'statement-hash', sourceLine: 12, balance: 1200,
        }).toJSON();
        const legacy = { ...original, transactionSubType: legacySubtype };
        const restored = Transaction.fromJSON(legacy);
        expect(restored.toJSON()).toEqual({ ...original, transactionSubType: 'debt',
          ...(legacySubtype !== 'debt' ? {
            legacyClassification: { subtype: legacySubtype, category: 'groceries', unresolved: true },
            reviewReasons: ['invalid_subtype_category', 'classification_unresolved'],
            classificationIssue: { kind: 'unresolved', message: 'The older saved classification could not be recovered safely. Review its subtype and category.' },
          } : {}) });
        expect(Transaction.fromJSON(restored.toJSON()).toJSON()).toEqual(restored.toJSON());
      }
    }
  });
});

describe('Transaction.toJSON', () => {
  it('serializes Date to ISO string', () => {
    const txn = new Transaction(
      '1', new Date('2024-01-15'), 'Test', 100, TransactionType.Debit,
      makeCategory('shopping'),
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, INR,
    );
    const json = txn.toJSON();
    expect(json.date).toBe('2024-01-15T00:00:00.000Z');
  });
});

describe('Transaction.fromJSON', () => {
  it('deserializes from JSON with Date rehydration', () => {
    const json = {
      id: '1', date: '2024-01-15T00:00:00.000Z', description: 'Test', amount: 100,
      type: TransactionType.Debit, category: 'shopping', localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      isInternational: false,
    };
    const txn = Transaction.fromJSON(json);
    expect(txn.date).toEqual(new Date('2024-01-15T00:00:00.000Z'));
  });
});

// H9: a non-canonical subtype string (e.g. an LLM-emitted "emi" that isn't in
// EXTRACTED_SUBTYPE_MAP) used to pass through fromJSON/fromExtracted verbatim and
// crash the role-table lookup. normalizeTransactionSubType rejects non-canonical values so
// the routing layer never sees one; these tests pin that boundary at the Transaction
// construction sites (routing.spec.ts covers rolesOf itself).
describe('Transaction — non-canonical subtype must not crash rolesOf', () => {
  const inrCurrency = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };

  it('marks a temporary bank debit placeholder inferred when constructed directly with an unknown subtype', () => {
    // The saved ledger first migrates this same input with fromStorage enabled.
    const json = {
      id: '1', date: '2024-01-15T00:00:00.000Z', description: 'Loan EMI', amount: 5000,
      type: TransactionType.Debit, category: 'loans', localCurrency: inrCurrency,
      transactionSubType: 'emi', isInternational: false, sourceType: SourceType.Bank,
    };

    const txn = Transaction.fromJSON(json);

    // Resolved to the canonical debit default, never the raw 'emi'.
    expect(TRANSACTION_SUB_TYPES).toContain(txn.transactionSubType);
    expect(txn.reviewReasons).toContain('subtype_inferred');
    expect(txn.transactionSubType).toBe('purchase');
    // The role-table lookup that previously threw must resolve cleanly to the default's roles.
    expect(() => rolesOf(txn)).not.toThrow();
    expect(rolesOf(txn)).toEqual(expect.arrayContaining(['outflow', 'spend']));
  });

  it('fromExtracted ignores an unknown subtype and marks its safe placeholder inferred', () => {
    // D1: extraction does not touch subtype at all, so a hallucinated string like "emi" is
    // not trusted. The producer keeps a marked placeholder until classification confirms it.
    const txn = Transaction.fromExtracted({
      date: '2024-01-15', description: 'Loan EMI', amount: 5000, type: 'debit',
      balance: null, localCurrency: 'INR', transactionSubType: 'emi', confidence: 0.9,
    }, inrCurrency, SourceType.Bank);

    expect(txn.transactionSubType).toBe('purchase');
    expect(txn.reviewReasons).toContain('subtype_inferred');
    expect(() => rolesOf(txn)).not.toThrow();
    expect(rolesOf(txn)).toEqual(expect.arrayContaining(['outflow', 'spend']));
  });
});

describe('Transaction.sourceFileHash', () => {
  const hash = 'abc123def456';

  it('toJSON includes sourceFileHash when set', () => {
    const txn = new Transaction(
      '1', new Date('2024-01-15'), 'Test', 100, TransactionType.Debit,
      makeCategory('shopping'),
      undefined, // balance
      undefined, // merchant
      undefined, // originalText
      undefined, // categoryConfidence
      undefined, // categorizedBy
      undefined, // sourceType
      undefined, // statementId
      undefined, // cardIssuer
      undefined, // cardLastFour
      undefined, // cardHolder
      { code: 'INR', symbol: '₹', name: 'Indian Rupee' }, // localCurrency
      undefined, // originalCurrency
      undefined, // originalAmount
      false,     // isInternational
      undefined, // isAnomaly
      undefined, // anomalyTypes
      undefined, // anomalyDetails
      undefined, // anomalyDismissed
      undefined, // transactionSubType
      undefined, // suggestedCategory
      undefined, // llmConfidence
      undefined, // verificationConfidence
      hash,      // sourceFileHash
    );
    expect(txn.toJSON().sourceFileHash).toBe(hash);
  });

  it('fromJSON restores sourceFileHash', () => {
    const json = {
      id: '1', date: '2024-01-15T00:00:00.000Z', description: 'Test', amount: 100,
      type: TransactionType.Debit, category: 'shopping',
      localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      isInternational: false,
      sourceFileHash: hash,
    };
    const txn = Transaction.fromJSON(json);
    expect(txn.sourceFileHash).toBe(hash);
  });

  it('sourceFileHash defaults to undefined when not provided', () => {
    const json = {
      id: '1', date: '2024-01-15T00:00:00.000Z', description: 'Test', amount: 100,
      type: TransactionType.Debit, category: 'shopping',
      localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      isInternational: false,
    };
    const txn = Transaction.fromJSON(json);
    expect(txn.sourceFileHash).toBeUndefined();
  });

  it('cloneWith preserves sourceFileHash', () => {
    const json = {
      id: '1', date: '2024-01-15T00:00:00.000Z', description: 'Test', amount: 100,
      type: TransactionType.Debit, category: 'shopping',
      localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      isInternational: false,
      sourceFileHash: hash,
    };
    const txn = Transaction.fromJSON(json);
    const cloned = txn.cloneWith({ description: 'Updated' });
    expect(cloned.sourceFileHash).toBe(hash);
    expect(cloned.description).toBe('Updated');
  });
});

// ── Getters ────────────────────────────────────────────────────────────────

describe('Transaction getters', () => {
  it('signedAmount is negative for debits', () => {
    const txn = Transaction.fromJSON({ id: '1', date: new Date().toISOString(), description: 'T', amount: 100, type: TransactionType.Debit, category: 'food', localCurrency: INR, isInternational: false });
    expect(txn.signedAmount).toBe(-100);
  });

  it('signedAmount is positive for credits', () => {
    const txn = Transaction.fromJSON({ id: '1', date: new Date().toISOString(), description: 'T', amount: 100, type: TransactionType.Credit, category: 'salary', localCurrency: INR, isInternational: false });
    expect(txn.signedAmount).toBe(100);
  });

  it('isCredit is true for Credit type', () => {
    const txn = Transaction.fromJSON({ id: '1', date: new Date().toISOString(), description: 'T', amount: 100, type: TransactionType.Credit, category: 'salary', localCurrency: INR, isInternational: false });
    expect(txn.isCredit).toBe(true);
    expect(txn.isDebit).toBe(false);
  });

  it('isDebit is true for Debit type', () => {
    const txn = Transaction.fromJSON({ id: '1', date: new Date().toISOString(), description: 'T', amount: 100, type: TransactionType.Debit, category: 'food', localCurrency: INR, isInternational: false });
    expect(txn.isDebit).toBe(true);
    expect(txn.isCredit).toBe(false);
  });
});

// ── fromJSON edge cases ────────────────────────────────────────────────────

describe('Transaction.fromJSON edge cases', () => {
  it('falls back to default category for unknown ID', () => {
    const json = {
      id: '1', date: '2024-01-15T00:00:00.000Z', description: 'T', amount: 100,
      type: TransactionType.Debit, category: 'nonexistent_category',
      localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      isInternational: false,
    };
    const txn = Transaction.fromJSON(json);
    expect(txn.category.id).toBe('other');
  });

  it('requires an explicit fallback when stored currency is missing', () => {
    const json = {
      id: '1', date: '2024-01-15T00:00:00.000Z', description: 'T', amount: 100,
      type: TransactionType.Debit, category: 'food',
      isInternational: false,
    };
    expect(() => Transaction.fromJSON(json)).toThrow('Transaction currency is required');
    const txn = Transaction.fromJSON(json, USD);
    expect(txn.localCurrency).toEqual(USD);
    expect(txn.amount).toBe(100);
  });

  it('defaults isInternational to false when missing', () => {
    const json = {
      id: '1', date: '2024-01-15T00:00:00.000Z', description: 'T', amount: 100,
      type: TransactionType.Debit, category: 'food',
      localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
    };
    const txn = Transaction.fromJSON(json as Parameters<typeof Transaction.fromJSON>[0]);
    expect(txn.isInternational).toBe(false);
  });

  it('takes absolute value of amount', () => {
    const json = {
      id: '1', date: '2024-01-15T00:00:00.000Z', description: 'T', amount: -500,
      type: TransactionType.Debit, category: 'food',
      localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      isInternational: false,
    };
    const txn = Transaction.fromJSON(json);
    expect(txn.amount).toBe(500);
  });

  it('preserves llmConfidence when defaulting a missing subtype (does NOT clobber to 0)', () => {
    // Regression: the load guarantee used to stamp llmConfidence 0 whenever the subtype was
    // missing, destroying the extraction confidence for EVERY pre-classification row (which
    // has no subtype by D1). That made every row read 0 and get flagged subtype_inferred.
    // The guarantee now only injects a default subtype; the extraction confidence is preserved.
    const json = {
      id: '1', date: '2024-01-15T00:00:00.000Z', description: 'T', amount: 100,
      type: TransactionType.Debit, category: 'shopping',
      localCurrency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      isInternational: false,
      llmConfidence: 0.9,
      // no transactionSubType — the load guarantee must inject one without touching confidence
    };
    const txn = Transaction.fromJSON(json);
    expect(txn.transactionSubType).toBe('purchase'); // guarantee injected a subtype
    expect(txn.llmConfidence).toBe(0.9);            // preserved — NOT clobbered to 0
  });
});

// ── toJSON/fromJSON roundtrip ────────────────────────────────────────────────

describe('Transaction toJSON/fromJSON roundtrip', () => {
  it('preserves independent evidence, scores and acknowledgements across edits and reloads', () => {
    const expected: TransactionJSON = {
      id: 'legacy-emi', date: '2025-02-10T00:00:00.000Z', description: 'Loan EMI',
      amount: 5000, balance: 0, type: TransactionType.Debit, sourceType: SourceType.Bank,
      category: 'other', localCurrency: USD, isInternational: false,
      legacyClassification: { subtype: 'emi', category: 'loans', unresolved: true },
      classificationIssue: { kind: 'unresolved', message: 'Check the repayment type.' },
      reviewReasons: ['classification_unresolved'], dismissedReviewReasons: ['date_interpretation_uncertain'],
      isAnomaly: true, anomalyTypes: [AnomalyType.HighAmount, AnomalyType.Duplicate],
      dismissedAnomalyTypes: [AnomalyType.HighAmount], sourceDateText: '10/02/2025',
      sourceLine: 15, sourceFileHash: 'bank-statement', llmConfidence: 0, verificationConfidence: 0.92,
    };
    let saved = Transaction.fromJSON(structuredClone(expected), INR);
    for (const description of ['Loan EMI', 'February instalment', 'February instalment']) {
      saved = saved.cloneWith({ description });
      const stored = JSON.parse(JSON.stringify(saved));
      expect(stored).toStrictEqual({ ...expected, description });
      saved = Transaction.fromJSON(stored, INR);
    }
  });
  it('preserves all fields through serialization cycle', () => {
    const original = new Transaction(
      'test-id',
      new Date('2024-06-15'),
      'Amazon Purchase',
      2499.99,
      TransactionType.Debit,
      makeCategory('shopping'),
      50000,          // balance
      'Amazon India', // merchant
      'AMAZON INDIA', // originalText
      0.92,           // categoryConfidence
      CategorizedBy.AI, // categorizedBy
      SourceType.CreditCard, // sourceType
      'stmt-001',     // statementId
      'Visa',         // cardIssuer
      '4242',         // cardLastFour
      'John Doe',     // cardHolder
      { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      { code: 'USD', symbol: '$', name: 'US Dollar' }, // originalCurrency
      30.00,          // originalAmount
      true,           // isInternational
      false,          // isAnomaly
      undefined,      // anomalyTypes
      undefined,      // anomalyDetails
      undefined,      // anomalyDismissed
      'purchase',     // transactionSubType
      'shopping',     // suggestedCategory
      0.95,           // llmConfidence
      0.88,           // verificationConfidence
      'sha256hash',   // sourceFileHash
    );

    const json = original.toJSON();
    const restored = Transaction.fromJSON(json);

    expect(restored.id).toBe('test-id');
    expect(restored.date).toEqual(new Date('2024-06-15'));
    expect(restored.description).toBe('Amazon Purchase');
    expect(restored.amount).toBe(2499.99);
    expect(restored.type).toBe(TransactionType.Debit);
    expect(restored.category.id).toBe('shopping');
    expect(restored.balance).toBe(50000);
    expect(restored.merchant).toBe('Amazon India');
    expect(restored.originalText).toBe('AMAZON INDIA');
    expect(restored.categoryConfidence).toBe(0.92);
    expect(restored.categorizedBy).toBe('ai');
    expect(restored.sourceType).toBe(SourceType.CreditCard);
    expect(restored.statementId).toBe('stmt-001');
    expect(restored.cardIssuer).toBe('Visa');
    expect(restored.cardLastFour).toBe('4242');
    expect(restored.cardHolder).toBe('John Doe');
    expect(restored.localCurrency.code).toBe('INR');
    expect(restored.originalCurrency!.code).toBe('USD');
    expect(restored.originalAmount).toBe(30.00);
    expect(restored.isInternational).toBe(true);
    expect(restored.transactionSubType).toBe('purchase');
    expect(restored.suggestedCategory).toBe('shopping');
    expect(restored.llmConfidence).toBe(0.95);
    expect(restored.verificationConfidence).toBe(0.88);
    expect(restored.sourceFileHash).toBe('sha256hash');
  });

  it('loads a saved transaction with the retired budget month without persisting it again', () => {
    const legacyRecord = {
      id: 'legacy-budget-month',
      date: '2024-06-15T00:00:00.000Z',
      description: 'Groceries',
      amount: 100,
      type: TransactionType.Debit,
      category: 'groceries',
      localCurrency: INR,
      isInternational: false,
      budgetMonth: '2024-05',
    };

    const restored = Transaction.fromJSON(legacyRecord);
    expect(restored.date).toEqual(new Date('2024-06-15T00:00:00.000Z'));
    expect(restored.toJSON()).not.toHaveProperty('budgetMonth');
  });
});

// ── formatSubType ──────────────────────────────────────────────────────────

describe('formatSubType', () => {
  it('capitalizes first letter', () => {
    expect(formatSubType('purchase')).toBe('Purchase');
  });

  it('replaces underscores with spaces', () => {
    expect(formatSubType('bill_payment')).toBe('Bill payment');
  });

  it('handles multi-underscore types', () => {
    expect(formatSubType('transfer_in')).toBe('Transfer in');
  });

  it('returns empty string for empty input', () => {
    expect(formatSubType('')).toBe('');
  });
});

// ── TRANSACTION_SUB_TYPES ──────────────────────────────────────────────────

describe('TRANSACTION_SUB_TYPES', () => {
  it('is a non-empty readonly array', () => {
    expect(TRANSACTION_SUB_TYPES.length).toBeGreaterThan(0);
  });

  it('contains expected sub-types', () => {
    expect(TRANSACTION_SUB_TYPES).toContain('purchase');
    expect(TRANSACTION_SUB_TYPES).toContain('debt');
    expect(TRANSACTION_SUB_TYPES).toContain('refund');
    expect(TRANSACTION_SUB_TYPES).toContain('bank_charge');
    expect(TRANSACTION_SUB_TYPES).toContain('self_transfer');
    expect(TRANSACTION_SUB_TYPES).toContain('rewards');
  });
});

describe('Transaction.sourceLine', () => {
  const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };

  it('fromExtracted carries sourceLine through', () => {
    const txn = Transaction.fromExtracted(
      { date: '2024-01-15', description: 'Amazon', amount: 100, type: 'debit', sourceLine: 42 },
      INR,
      SourceType.Bank,
    );
    expect(txn.sourceLine).toBe(42);
  });

  it('fromExtracted leaves sourceLine undefined when the model echoed nothing', () => {
    const txn = Transaction.fromExtracted(
      { date: '2024-01-15', description: 'Amazon', amount: 100, type: 'debit' },
      INR,
      SourceType.Bank,
    );
    expect(txn.sourceLine).toBeUndefined();
  });

  it('survives the toJSON/fromJSON round-trip', () => {
    const txn = Transaction.fromExtracted(
      { date: '2024-01-15', description: 'Amazon', amount: 100, type: 'debit', sourceLine: 7 },
      INR,
      SourceType.Bank,
    );
    const restored = Transaction.fromJSON(txn.toJSON());
    expect(restored.sourceLine).toBe(7);
  });

  it('fromJSON tolerates a missing sourceLine (older persisted data)', () => {
    const txn = Transaction.fromExtracted(
      { date: '2024-01-15', description: 'Amazon', amount: 100, type: 'debit' },
      INR,
      SourceType.Bank,
    );
    const json = txn.toJSON();
    delete (json as unknown as Record<string, unknown>).sourceLine;
    expect(Transaction.fromJSON(json).sourceLine).toBeUndefined();
  });
});
