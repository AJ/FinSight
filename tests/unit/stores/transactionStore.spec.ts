import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { savedEditOf } from '@tests/unit/savedEditOf';
import { selectBankBalance } from '@/lib/statements/statementDates';
import { CategorizedBy, SourceType } from '@/types';
import { makeTransaction as _makeTransaction, makeCategory } from '@tests/unit/factories';
import { rolesOf } from '@/lib/analytics/routing';
import { useSettingsStore } from '@/lib/store/settingsStore';
import type { BankStatementSummary } from '@/models/BankStatementSummary';

function makeTransaction(id: string = 'txn-1', amount: number = 1299, description: string = 'Test Transaction') {
  return _makeTransaction({ id, amount, description });
}

describe('useTransactionStore', () => {
  it('07F retains effective closing-date ordering through persistence regardless of import order', async () => {
    const base: BankStatementSummary = { id: 'november', bankName: null, accountNumber: null,
      statementDate: '2025-12-05', statementPeriodStart: '2025-11-01', statementPeriodEnd: '2025-11-30',
      openingBalance: null, closingBalance: 1000 };
    useTransactionStore.setState({ bankSummaries: [] });
    useTransactionStore.getState().addBankSummary(base);
    useTransactionStore.getState().addBankSummary({ ...base, id: 'october', statementDate: '2025-12-10',
      statementPeriodStart: '2025-10-01', statementPeriodEnd: '2025-10-31', closingBalance: 800 });
    await useTransactionStore.persist.rehydrate();
    const selected = selectBankBalance(useTransactionStore.getState().bankSummaries);
    expect(selected.statement?.closingBalance).toBe(1000);
    expect(selected.evidence.date).toEqual(new Date(2025, 10, 30));
    expect(useTransactionStore.getState().bankSummaries.map(s => s.statementDate)).toEqual(['2025-12-05', '2025-12-10']);
    useTransactionStore.setState(state => ({ bankSummaries: [...state.bankSummaries].reverse() }));
    expect(selectBankBalance(useTransactionStore.getState().bankSummaries).statement?.closingBalance).toBe(1000);
  });
  it('loads persisted USD settings before transaction restoration on a fresh module load', async () => {
    const settings = localStorage.getItem('settings-storage');
    const usd = { code: 'USD', symbol: '$', name: 'US Dollar' };
    const explicit = makeTransaction('cold-explicit').toJSON();
    try {
      localStorage.setItem('settings-storage', JSON.stringify({ version: 0, state: { currency: usd } }));
      localStorage.setItem('transaction-storage', JSON.stringify({ version: 4, state: {
        transactions: [{ ...explicit, id: 'cold-missing', localCurrency: undefined }, explicit], bankSummaries: [],
      } }));
      vi.resetModules();
      const { useTransactionStore: freshStore } = await import('@/lib/store/transactionStore');
      const [missing, recorded] = freshStore.getState().transactions;
      expect(missing.localCurrency).toEqual(usd);
      expect(missing.toJSON()).toEqual({ ...explicit, id: 'cold-missing', localCurrency: usd });
      expect(recorded.toJSON()).toEqual(explicit);
    } finally {
      if (settings) localStorage.setItem('settings-storage', settings);
      else useSettingsStore.getState().setCurrency(useSettingsStore.getState().currency);
      vi.resetModules();
    }
  });
  it('restores currency-less transactions using hydrated USD settings without replacing explicit INR', async () => {
    const originalSetting = useSettingsStore.getState().currency;
    const usd = { code: 'USD', symbol: '$', name: 'US Dollar' };
    try {
      const settings = JSON.parse(localStorage.getItem('settings-storage') ?? '{"state":{},"version":0}');
      localStorage.setItem('settings-storage', JSON.stringify({ ...settings, state: { ...settings.state, currency: usd } }));
      await useSettingsStore.persist.rehydrate();
      expect(useSettingsStore.getState().currency).toEqual(usd);
      const explicit = makeTransaction('explicit').toJSON();
      localStorage.setItem('transaction-storage', JSON.stringify({ version: 4, state: {
        transactions: [{ ...explicit, id: 'missing', localCurrency: undefined }, explicit], bankSummaries: [],
      } }));
      await useTransactionStore.persist.rehydrate();
      const [missing, recorded] = useTransactionStore.getState().transactions;
      expect(missing.localCurrency).toEqual(usd);
      expect(missing.toJSON()).toEqual({ ...explicit, id: 'missing', localCurrency: usd });
      expect(recorded.toJSON()).toEqual(explicit);
    } finally {
      useSettingsStore.setState({ currency: originalSetting });
    }
  });
  beforeEach(() => {
    useTransactionStore.getState().clearAll();
  });

  it('keeps contradictory debt_payment evidence without counting groceries as a debt payment', async () => {
    const transaction = _makeTransaction({
      id: 'old-stored-debt', description: 'Credit Card Payment', amount: 800,
      category: makeCategory('groceries'), transactionSubType: 'purchase', sourceType: SourceType.Bank,
      reviewReasons: ['invalid_subtype_category'], categorizedBy: CategorizedBy.Manual,
    }).toJSON();
    localStorage.setItem('transaction-storage', JSON.stringify({
      state: { transactions: [{ ...transaction, transactionSubType: 'debt_payment' }], bankSummaries: [] }, version: 4,
    }));
    await useTransactionStore.persist.rehydrate();
    const restored = useTransactionStore.getState().transactions[0];
    expect(rolesOf(restored)).toEqual(['outflow']);
    expect(restored.toJSON()).toEqual({ ...transaction, transactionSubType: undefined,
      legacyClassification: { subtype: 'debt_payment', category: 'groceries', unresolved: true },
      reviewReasons: ['invalid_subtype_category', 'classification_unresolved'],
      classificationIssue: { kind: 'unresolved', message: 'The older saved classification could not be recovered safely. Review its subtype and category.' },
    });
    // Persist again through a normal store update; restored debt must remain stable.
    useTransactionStore.getState().setSelectedIds([]);
    await useTransactionStore.persist.rehydrate();
    expect(useTransactionStore.getState().transactions[0].toJSON()).toEqual(restored.toJSON());
  });

  it('restores an unknown bank debit as cash paid out without treating it as a purchase', async () => {
    const row = { ...makeTransaction('unknown-bank', 5000, 'Loan EMI').toJSON(),
      sourceType: 'bank', type: 'debit', category: 'loans', transactionSubType: 'emi', reviewReasons: [] };
    localStorage.setItem('transaction-storage', JSON.stringify({ version: 4, state: { transactions: [row] } }));
    for (let pass = 0; pass < 2; pass++) {
      await useTransactionStore.persist.rehydrate();
      const [saved] = useTransactionStore.getState().transactions;
      expect(saved.transactionSubType).toBeUndefined();
      expect(saved.legacyClassification).toEqual({ subtype: 'emi', category: 'loans', unresolved: true });
      expect(saved.reviewReasons).toContain('classification_unresolved');
      expect(saved.amount).toBe(5000);
      expect(rolesOf(saved)).toEqual(['outflow']);
      useTransactionStore.getState().setSelectedIds([]);
    }
  });

  it('keeps bank movement but excludes conflicting purposes and unknown card spending through reload', async () => {
    const base = makeTransaction().toJSON();
    const rows = [
      { id: 'unknown', sourceType: 'credit_card', type: 'debit', transactionSubType: 'emi', category: 'other' },
      { id: 'missing', sourceType: 'credit_card', type: 'debit', transactionSubType: undefined, category: 'other' },
      { id: 'credit', sourceType: 'bank', type: 'credit', transactionSubType: 'purchase', category: 'groceries' },
      { id: 'debit', sourceType: 'bank', type: 'debit', transactionSubType: 'purchase', category: 'investment' },
      { id: 'conflict', sourceType: 'bank', type: 'credit', transactionSubType: 'interest', category: 'salary' },
    ].map(row => ({ ...base, ...row, reviewReasons: [], dismissedReviewReasons: ['classification_unresolved'] }));
    localStorage.setItem('transaction-storage', JSON.stringify({ state: { transactions: rows }, version: 4 }));
    await useTransactionStore.persist.rehydrate();
    const restored = useTransactionStore.getState().transactions;
    expect(restored.map(rolesOf)).toEqual([[], [], ['inflow'], ['outflow'], ['inflow']]);
    for (const row of restored) {
      expect(row.reviewReasons).toContain('classification_unresolved');
      expect(row.dismissedReviewReasons).not.toContain('classification_unresolved');
    }
    useTransactionStore.getState().setSelectedIds([]);
    await useTransactionStore.persist.rehydrate();
    expect(useTransactionStore.getState().transactions.map(t => t.toJSON())).toEqual(restored.map(t => t.toJSON()));
  });

  describe('addTransactions', () => {
    it.each([undefined, null, '', 'Bank', 'unknown', 0])('rejects source %s atomically, including with dedup bypassed', (source) => {
      const existing = makeTransaction('existing', 10, 'Already stored');
      useTransactionStore.getState().addTransactions([existing]);
      const malformed = makeTransaction('malformed', 30, 'Invalid incoming source').cloneWith({
        sourceType: source as SourceType,
      });
      const valid = makeTransaction('valid', 20, 'Valid incoming source');
      const before = useTransactionStore.getState();
      const persistedBefore = localStorage.getItem('transaction-storage');

      for (const skipDedup of [false, true]) {
        expect(() => before.addTransactions([valid, malformed], { skipDedup })).toThrow('Transaction source must be "bank" or "credit_card"');
        expect(useTransactionStore.getState()).toBe(before);
        expect(localStorage.getItem('transaction-storage')).toBe(persistedBefore);
      }
    });

    it('preserves valid bank/card sources through edits and store reload', async () => {
      const transactions = [
        _makeTransaction({ id: 'bank-source', description: 'Bank receipt', sourceType: SourceType.Bank }),
        _makeTransaction({ id: 'card-source', description: 'Card purchase', sourceType: SourceType.CreditCard }),
      ];
      useTransactionStore.getState().addTransactions(transactions);
      const card = useTransactionStore.getState().transactions[1];
      useTransactionStore.getState().editTransaction(card, { ...savedEditOf(card), description: 'Reviewed card purchase' });
      expect(useTransactionStore.getState().transactions[1].description).toBe('Reviewed card purchase');
      const expected = useTransactionStore.getState().transactions.map(t => t.toJSON());
      await useTransactionStore.persist.rehydrate();
      expect(useTransactionStore.getState().transactions.map(t => t.toJSON())).toEqual(expected);
      expect(expected.map(t => t.sourceType)).toEqual([SourceType.Bank, SourceType.CreditCard]);
    });

    it('adds transactions', () => {
      const txns = [
        makeTransaction('txn-a', 100, 'Add test 1'),
        makeTransaction('txn-b', 200, 'Add test 2'),
      ];
      useTransactionStore.getState().addTransactions(txns);
      expect(useTransactionStore.getState().transactions).toHaveLength(2);
    });

    it('deduplicates by signature', () => {
      const txn = makeTransaction('dedup-1', 300, 'Dedup test');
      useTransactionStore.getState().addTransactions([txn]);
      useTransactionStore.getState().addTransactions([txn]);
      expect(useTransactionStore.getState().transactions.filter(t => t.description === 'Dedup test')).toHaveLength(1);
    });

    it('bypasses deduplication when skipDedup is true', () => {
      const txn = makeTransaction('skip-dedup-1', 300, 'Skip dedup test');
      useTransactionStore.getState().addTransactions([txn]);
      useTransactionStore.getState().addTransactions([txn], { skipDedup: true });
      expect(useTransactionStore.getState().transactions.filter(t => t.description === 'Skip dedup test')).toHaveLength(2);
    });

    it('deduplicates when skipDedup is false', () => {
      const txn = makeTransaction('skip-dedup-false', 300, 'Skip dedup false');
      useTransactionStore.getState().addTransactions([txn]);
      useTransactionStore.getState().addTransactions([txn], { skipDedup: false });
      expect(useTransactionStore.getState().transactions.filter(t => t.description === 'Skip dedup false')).toHaveLength(1);
    });

    it('deduplicates when options are omitted', () => {
      const txn = makeTransaction('no-opts', 300, 'No opts');
      useTransactionStore.getState().addTransactions([txn]);
      useTransactionStore.getState().addTransactions([txn]);
      expect(useTransactionStore.getState().transactions.filter(t => t.description === 'No opts')).toHaveLength(1);
    });
  });

  describe('saved edits', () => {
    it('persists corrected fields while retaining source, merchant, balance, advisories and unrelated rows', async () => {
      const first = makeTransaction('keep', 100, 'Keep');
      const second = _makeTransaction({ id: 'change', transactionSubType: 'purchase',
        description: 'Original', merchant: 'Store', reviewReasons: ['low_confidence'] }).cloneWith({ balance: 50000 });
      useTransactionStore.getState().addTransactions([first, second]);
      const [other, saved] = useTransactionStore.getState().transactions;
      const before = other.toJSON();
      const date = new Date('2025-03-20T10:00:00Z');
      const draft = { ...savedEditOf(saved), amount: 7500, description: 'Changed', date,
        sourceType: SourceType.CreditCard, merchant: 'Ignored', balance: 1 };
      useTransactionStore.getState().editTransaction(saved, draft);
      await useTransactionStore.persist.rehydrate();
      const [unchanged, edited] = useTransactionStore.getState().transactions;
      expect(unchanged.toJSON()).toEqual(before);
      expect(edited.toJSON()).toMatchObject({ amount: 7500, description: 'Changed', date: date.toISOString(),
        sourceType: SourceType.Bank, balance: 50000, merchant: 'Store', reviewReasons: ['low_confidence'] });
    });

    it('rejects a save after deletion without recreating the missing row', () => {
      const missing = makeTransaction('missing');
      expect(() => useTransactionStore.getState().editTransaction(missing,
        { ...savedEditOf(missing), category: 'dining' })).toThrow(/no longer exists/);
      expect(useTransactionStore.getState().transactions).toEqual([]);
    });

    it('loads legacy source-less rows without rewriting or assigning bank roles, and rejects edits until a source is known', async () => {
      const legacy = makeTransaction('legacy-source').cloneWith({ sourceType: undefined }).toJSON();
      const persisted = JSON.stringify({ state: { transactions: [legacy], bankSummaries: [] }, version: 4 });
      localStorage.setItem('transaction-storage', persisted);
      await useTransactionStore.persist.rehydrate();
      const restored = useTransactionStore.getState().transactions[0];
      expect(restored.sourceType).toBeUndefined();
      expect(rolesOf(restored)).toEqual([]);
      expect(localStorage.getItem('transaction-storage')).toBe(persisted);
      expect(() => useTransactionStore.getState().editTransaction(restored,
        { ...savedEditOf(restored), description: 'Legacy correction' })).toThrow(/source/);
      expect(localStorage.getItem('transaction-storage')).toBe(persisted);
    });
  });

  describe('deleteTransaction', () => {
    it('removes matching transaction', () => {
      useTransactionStore.getState().addTransactions([
        makeTransaction('del-1'),
        makeTransaction('del-2'),
      ]);
      useTransactionStore.getState().deleteTransaction('del-1');
      expect(useTransactionStore.getState().transactions).toHaveLength(1);
      expect(useTransactionStore.getState().transactions[0].id).toBe('del-2');
    });

    it('is a no-op for nonexistent id', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('del-3')]);
      useTransactionStore.getState().deleteTransaction('nonexistent');
      expect(useTransactionStore.getState().transactions).toHaveLength(1);
    });
  });

  describe('clearAll', () => {
    it('removes all transactions and selection', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('c-1')]);
      useTransactionStore.getState().setSelectedIds(['c-1']);
      useTransactionStore.getState().clearAll();
      expect(useTransactionStore.getState().transactions).toHaveLength(0);
      expect(useTransactionStore.getState().selectedIds).toHaveLength(0);
    });
  });

  describe('selection actions', () => {
    it('toggleSelection adds id when not selected', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('sel-1')]);
      useTransactionStore.getState().toggleSelection('sel-1');
      expect(useTransactionStore.getState().selectedIds).toContain('sel-1');
    });

    it('toggleSelection removes id when already selected', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('sel-2')]);
      useTransactionStore.getState().toggleSelection('sel-2');
      useTransactionStore.getState().toggleSelection('sel-2');
      expect(useTransactionStore.getState().selectedIds).not.toContain('sel-2');
    });

    it('selects only the supplied visible IDs and replaces a previous selection', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('a'), makeTransaction('b', 20)]);
      useTransactionStore.getState().setSelectedIds(['a']);
      useTransactionStore.getState().setSelectedIds(['b']);
      expect(useTransactionStore.getState().selectedIds).toEqual(['b']);
    });

    it('clearSelection empties selectedIds', () => {
      useTransactionStore.getState().setSelectedIds(['a', 'b']);
      useTransactionStore.getState().clearSelection();
      expect(useTransactionStore.getState().selectedIds).toHaveLength(0);
    });

    it('setSelectedIds replaces selection', () => {
      useTransactionStore.getState().setSelectedIds(['x', 'y']);
      expect(useTransactionStore.getState().selectedIds).toEqual(['x', 'y']);
    });
  });

  describe('getTransactionsNeedingReview', () => {
    it('returns transactions that carry review reasons', () => {
      useTransactionStore.getState().addTransactions([
        _makeTransaction({ id: 'rev-1', reviewReasons: ['low_confidence'] }),
        _makeTransaction({ id: 'rev-2', reviewReasons: [] }),
      ]);
      const result = useTransactionStore.getState().getTransactionsNeedingReview();
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('rev-1');
    });

    it('does not carry an import-only duplicate warning into saved transactions', () => {
      useTransactionStore.getState().addTransactions([
        _makeTransaction({ id: 'import-duplicate', reviewReasons: ['fingerprint_collision'] })
          .cloneWith({ dismissedReviewReasons: ['low_confidence'] }),
      ]);
      const saved = useTransactionStore.getState().transactions[0];
      expect(saved.reviewReasons).toEqual([]);
      expect(saved.dismissedReviewReasons).toEqual(['low_confidence']);
      expect(useTransactionStore.getState().getTransactionsNeedingReview()).toEqual([]);
    });

    it('returns empty when no transactions need review', () => {
      useTransactionStore.getState().addTransactions([
        _makeTransaction({ id: 'rev-3', reviewReasons: [] }),
      ]);
      expect(useTransactionStore.getState().getTransactionsNeedingReview()).toHaveLength(0);
    });
  });

  describe('anomaly actions', () => {
    it('dismissAnomaly sets flag', () => {
      useTransactionStore.getState().addTransactions([_makeTransaction({ id: 'anom-1', isAnomaly: true })]);
      useTransactionStore.getState().dismissAnomaly('anom-1');
      expect(useTransactionStore.getState().transactions.find(t => t.id === 'anom-1')?.anomalyDismissed).toBe(true);
    });

    it('restoreAnomaly clears flag', () => {
      useTransactionStore.getState().addTransactions([_makeTransaction({ id: 'anom-2', isAnomaly: true })]);
      useTransactionStore.getState().dismissAnomaly('anom-2');
      useTransactionStore.getState().restoreAnomaly('anom-2');
      expect(useTransactionStore.getState().transactions.find(t => t.id === 'anom-2')?.anomalyDismissed).toBe(false);
    });

    it('dismissAnomaly rejects a missing row and preserves existing state', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('anom-noop')]);
      const before = useTransactionStore.getState().transactions[0].anomalyDismissed;
      expect(() => useTransactionStore.getState().dismissAnomaly('nonexistent')).toThrow('no longer present');
      expect(useTransactionStore.getState().transactions[0].anomalyDismissed).toBe(before);
    });

    it('restoreAnomaly rejects a missing row and preserves existing state', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('anom-restore-noop')]);
      expect(() => useTransactionStore.getState().restoreAnomaly('nonexistent')).toThrow('no longer present');
      expect(useTransactionStore.getState().transactions).toHaveLength(1);
    });
  });

  describe('hasFileImported', () => {
    it('returns alreadyImported false when no match', () => {
      const result = useTransactionStore.getState().hasFileImported('hash123');
      expect(result.alreadyImported).toBe(false);
    });

    it('returns import metadata when hash matches', () => {
      const txn = _makeTransaction({
        id: 'hash-1',
        date: new Date('2024-03-15'),
        sourceType: SourceType.Bank,
        sourceFileHash: 'abc123',
      });
      useTransactionStore.getState().addTransactions([txn]);

      const result = useTransactionStore.getState().hasFileImported('abc123');
      expect(result.alreadyImported).toBe(true);
      expect(result.sourceType).toBe(SourceType.Bank);
    });

    it('returns alreadyImported across multiple transactions sharing a hash, with no import date', () => {
      // No import timestamp is recorded anywhere, so hasFileImported must not
      // synthesize one from the transactions' own dates (it previously returned
      // the earliest transaction date mislabeled as the import date).
      useTransactionStore.getState().addTransactions([
        _makeTransaction({ id: 'hash-early', date: new Date('2024-01-10'), sourceFileHash: 'same-hash', sourceType: SourceType.Bank }),
        _makeTransaction({ id: 'hash-late', date: new Date('2024-06-15'), sourceFileHash: 'same-hash', sourceType: SourceType.Bank }),
      ]);

      const result = useTransactionStore.getState().hasFileImported('same-hash');
      expect(result.alreadyImported).toBe(true);
      expect(result.sourceType).toBe(SourceType.Bank);
      expect('importDate' in result).toBe(false);
    });

    it('returns sourceType from matching transaction', () => {
      useTransactionStore.getState().addTransactions([
        _makeTransaction({ id: 'hash-cc', date: new Date('2024-03-15'), sourceFileHash: 'cc-hash', sourceType: SourceType.CreditCard }),
      ]);

      const result = useTransactionStore.getState().hasFileImported('cc-hash');
      expect(result.alreadyImported).toBe(true);
      expect(result.sourceType).toBe(SourceType.CreditCard);
    });
  });

  describe('persist rehydration', () => {
    it('converts plain JSON objects to Transaction instances via merge', async () => {
      const txn = _makeTransaction({ id: 'rehydrate-test' });
      // Serialize to plain JSON (simulates what localStorage stores)
      const json = txn.toJSON();

      localStorage.setItem('transaction-storage', JSON.stringify({
        state: { transactions: [json] },
        version: 0,
      }));

      const { useTransactionStore: freshStore } = await import('@/lib/store/transactionStore?' + Date.now());
      const transactions = freshStore.getState().transactions;

      expect(transactions).toHaveLength(1);
      // rehydrateTransactions should have called Transaction.fromJSON on the plain object
      expect(transactions[0].constructor.name).toBe('Transaction');
      expect(transactions[0].id).toBe('rehydrate-test');
      expect(transactions[0].date).toBeInstanceOf(Date);

      localStorage.removeItem('transaction-storage');
    });

    it('preserves a legacy category object identity during persisted restoration', async () => {
      // Simulate a persisted transaction where category is an object (not a string ID)
      const json = {
        id: 'rehydrate-nocat',
        date: '2024-06-15T00:00:00.000Z',
        description: 'No category test',
        amount: 100,
        type: 'debit',
        category: { id: 'shopping', name: 'Shopping' }, // object, not string
        balance: null,
      };

      localStorage.setItem('transaction-storage', JSON.stringify({
        state: { transactions: [json] },
        version: 0,
      }));

      const { useTransactionStore: freshStore } = await import('@/lib/store/transactionStore?' + Date.now());
      const transactions = freshStore.getState().transactions;

      expect(transactions).toHaveLength(1);
      expect(transactions[0].category.id).toBe('shopping');

      localStorage.removeItem('transaction-storage');
    });
  });

  describe('hasFileImported with sourceType undefined', () => {
    it('returns undefined sourceType when transaction sourceType is falsy', async () => {
      // Create a transaction directly via JSON to control sourceType
      const json = _makeTransaction({
        id: 'hash-nosrc',
        date: new Date('2024-03-15'),
        sourceFileHash: 'xyz',
      }).toJSON();
      // Override sourceType to be null in the raw JSON
      json.sourceType = null as unknown as undefined;

      // Use persist rehydration to get a transaction with null sourceType
      localStorage.setItem('transaction-storage', JSON.stringify({
        state: { transactions: [json] },
        version: 0,
      }));

      const { useTransactionStore: freshStore } = await import('@/lib/store/transactionStore?' + Date.now());

      const result = freshStore.getState().hasFileImported('xyz');
      expect(result.alreadyImported).toBe(true);
      expect(result.sourceType).toBeUndefined();

      localStorage.removeItem('transaction-storage');
    });
  });

  describe('persist migration (v2/v3/v4)', () => {
    // Every version reaches the shared model restoration. Versioned migration
    // still adds missing bank-summary storage without guessing classifications.

    it('v3 step: adds an empty bankSummaries list when one is missing (saved version < 3)', async () => {
      localStorage.setItem('transaction-storage', JSON.stringify({
        state: { transactions: [] },
        version: 2,
      }));

      const { useTransactionStore: freshStore } = await import('@/lib/store/transactionStore?' + Date.now());
      expect(freshStore.getState().bankSummaries).toEqual([]);

      localStorage.removeItem('transaction-storage');
    });

    it('old subtype conversion preserves an ambiguous saved category rather than classifying by narration', async () => {
      localStorage.setItem('transaction-storage', JSON.stringify({
        state: {
          transactions: [{
            id: 'mig-v2', date: '2024-01-15T00:00:00.000Z', description: 'NEFT-HDFC CC Payment',
            amount: 5000, type: 'debit', category: 'bills', transactionSubType: 'bill_payment', balance: null,
          }],
        },
        version: 1,
      }));

      const { useTransactionStore: freshStore } = await import('@/lib/store/transactionStore?' + Date.now());
      const txn = freshStore.getState().transactions[0];
      expect(txn.category.id).toBe('bills');
      expect(txn.transactionSubType).toBeUndefined();
      expect(txn.legacyClassification).toEqual({ subtype: 'bill_payment', category: 'bills', unresolved: true });
      expect(rolesOf(txn)).toEqual([]);
      expect(txn.reviewReasons).toContain('classification_unresolved');

      localStorage.removeItem('transaction-storage');
    });

    it('v4 step: restores a category the buggy v3 migration wiped empty (saved version < 4)', async () => {
      // The explicit Income subtype establishes its one permitted category.
      localStorage.setItem('transaction-storage', JSON.stringify({
        state: {
          transactions: [{
            id: 'mig-v4', date: '2024-02-15T00:00:00.000Z', description: 'Salary - February',
            amount: 50000, type: 'credit', category: '', transactionSubType: 'income',
            sourceType: 'bank', balance: null,
          }],
        },
        version: 3,
      }));

      const { useTransactionStore: freshStore } = await import('@/lib/store/transactionStore?' + Date.now());
      expect(freshStore.getState().transactions[0].category.id).toBe('income');

      localStorage.removeItem('transaction-storage');
    });

    it('current-version deficient typed data uses the same evidence-based restoration', async () => {
      localStorage.setItem('transaction-storage', JSON.stringify({
        state: {
          transactions: [{
            id: 'mig-gate', date: '2024-02-15T00:00:00.000Z', description: 'Salary - February',
            amount: 50000, type: 'credit', category: '', transactionSubType: 'income',
            sourceType: 'bank', balance: null,
          }],
        },
        version: 4,
      }));

      const { useTransactionStore: freshStore } = await import('@/lib/store/transactionStore?' + Date.now());
      expect(freshStore.getState().transactions[0].category.id).toBe('income');

      localStorage.removeItem('transaction-storage');
    });

    it('version 0 adds bankSummaries but does not invent a loan category from description', async () => {
      localStorage.setItem('transaction-storage', JSON.stringify({
        state: {
          transactions: [{
            id: 'mig-v0', date: '2024-01-15T00:00:00.000Z', description: 'EMI - Personal Loan',
            amount: 15000, type: 'debit', category: 'bills', transactionSubType: 'bill_payment', balance: null,
          }],
        },
        version: 0,
      }));

      const { useTransactionStore: freshStore } = await import('@/lib/store/transactionStore?' + Date.now());
      const txn = freshStore.getState().transactions[0];
      expect(txn.category.id).toBe('bills');
      expect(txn.transactionSubType).toBeUndefined();
      expect(txn.legacyClassification).toEqual({ subtype: 'bill_payment', category: 'bills', unresolved: true });
      expect(rolesOf(txn)).toEqual([]);
      expect(txn.reviewReasons).toContain('classification_unresolved');
      expect(freshStore.getState().bankSummaries).toEqual([]);

      localStorage.removeItem('transaction-storage');
    });
  });
});
