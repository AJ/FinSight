import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { CategorizedBy, SourceType, type Transaction } from '@/types';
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
    expect(useTransactionStore.getState().getMostRecentBalance()).toEqual({ closing: 1000, date: new Date(2025, 10, 30) });
    expect(useTransactionStore.getState().bankSummaries.map(s => s.statementDate)).toEqual(['2025-12-05', '2025-12-10']);
    useTransactionStore.setState(state => ({ bankSummaries: [...state.bankSummaries].reverse() }));
    expect(useTransactionStore.getState().getMostRecentBalance()?.closing).toBe(1000);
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

  it('restores current-version debt_payment data without rerunning category migration', async () => {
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
    expect(restored.toJSON()).toEqual({ ...transaction, transactionSubType: 'debt',
      legacyClassification: { subtype: 'debt_payment', category: 'groceries', unresolved: true },
      reviewReasons: ['invalid_subtype_category', 'classification_unresolved'],
      classificationIssue: { kind: 'unresolved', message: 'The older saved classification could not be recovered safely. Review its subtype and category.' },
    });
    // Persist again through a normal store update; restored debt must remain stable.
    useTransactionStore.getState().setSelectedIds([]);
    await useTransactionStore.persist.rehydrate();
    expect(useTransactionStore.getState().transactions[0].toJSON()).toEqual(restored.toJSON());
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
      useTransactionStore.getState().updateTransaction('card-source', { description: 'Reviewed card purchase' });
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

  describe('updateTransaction', () => {
    it.each([undefined, null, '', 'unknown'])('rejects an explicit invalid source replacement %s without applying other edits', (source) => {
      useTransactionStore.getState().addTransactions([makeTransaction('source-edit')]);
      const before = useTransactionStore.getState();
      const persistedBefore = localStorage.getItem('transaction-storage');
      expect(() => before.updateTransaction('source-edit', {
        sourceType: source as SourceType, description: 'Must not be applied',
      })).toThrow('Transaction source must be "bank" or "credit_card"');
      expect(useTransactionStore.getState()).toBe(before);
      expect(localStorage.getItem('transaction-storage')).toBe(persistedBefore);
    });

    it('accepts an explicit valid source replacement', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('valid-source-edit')]);
      const original = useTransactionStore.getState().transactions[0].toJSON();
      useTransactionStore.getState().updateTransaction('valid-source-edit', { sourceType: SourceType.CreditCard });
      expect(useTransactionStore.getState().transactions[0].toJSON()).toEqual({ ...original, sourceType: SourceType.CreditCard });
    });

    it('loads legacy source-less rows without rewriting or assigning bank roles, and permits unrelated edits', async () => {
      const legacy = makeTransaction('legacy-source').cloneWith({ sourceType: undefined }).toJSON();
      const persisted = JSON.stringify({ state: { transactions: [legacy], bankSummaries: [] }, version: 4 });
      localStorage.setItem('transaction-storage', persisted);
      await useTransactionStore.persist.rehydrate();
      const restored = useTransactionStore.getState().transactions[0];
      expect(restored.sourceType).toBeUndefined();
      expect(rolesOf(restored)).toEqual([]);
      expect(localStorage.getItem('transaction-storage')).toBe(persisted);
      useTransactionStore.getState().updateTransaction('legacy-source', { description: 'Legacy correction' });
      expect(useTransactionStore.getState().transactions[0].sourceType).toBeUndefined();
    });

    it('updates description on matching transaction', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('upd-1')]);
      useTransactionStore.getState().updateTransaction('upd-1', { description: 'Updated' });
      expect(useTransactionStore.getState().transactions[0].description).toBe('Updated');
    });

    it('resolves category from string ID', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('upd-2')]);
      // Production code resolves string category IDs via typeof check at runtime
      useTransactionStore.getState().updateTransaction('upd-2', { category: 'dining' } as unknown as Partial<Transaction>);
      expect(useTransactionStore.getState().transactions[0].category.id).toBe('dining');
    });

    it('resolves category from Category instance', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('upd-3')]);
      useTransactionStore.getState().updateTransaction('upd-3', { category: makeCategory('groceries') });
      expect(useTransactionStore.getState().transactions[0].category.id).toBe('groceries');
    });

    it('preserves fields not in updates', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('upd-4', 500, 'Original')]);
      useTransactionStore.getState().updateTransaction('upd-4', { description: 'Changed' });
      const txn = useTransactionStore.getState().transactions[0];
      expect(txn.amount).toBe(500);
      expect(txn.description).toBe('Changed');
    });

    it('leaves non-matching transactions unchanged', () => {
      useTransactionStore.getState().addTransactions([
        makeTransaction('upd-5', 100, 'Keep'),
        makeTransaction('upd-6', 200, 'Change'),
      ]);
      useTransactionStore.getState().updateTransaction('upd-6', { amount: 999 });
      expect(useTransactionStore.getState().transactions[0].amount).toBe(100);
    });

    it('updates amount', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('upd-amt')]);
      useTransactionStore.getState().updateTransaction('upd-amt', { amount: 7500 });
      expect(useTransactionStore.getState().transactions[0].amount).toBe(7500);
    });

    it('updates date', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('upd-date')]);
      const newDate = new Date('2025-03-20');
      useTransactionStore.getState().updateTransaction('upd-date', { date: newDate });
      expect(useTransactionStore.getState().transactions[0].date.getFullYear()).toBe(2025);
    });

    it('updates balance', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('upd-bal')]);
      useTransactionStore.getState().updateTransaction('upd-bal', { balance: 50000 });
      expect(useTransactionStore.getState().transactions[0].balance).toBe(50000);
    });

    it('updates merchant', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('upd-merch')]);
      useTransactionStore.getState().updateTransaction('upd-merch', { merchant: 'AMAZON' });
      expect(useTransactionStore.getState().transactions[0].merchant).toBe('AMAZON');
    });

    it('updates anomaly fields', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('upd-anom')]);
      useTransactionStore.getState().updateTransaction('upd-anom', {
        isAnomaly: true,
        anomalyDismissed: true,
      } as Partial<Transaction>);
      const txn = useTransactionStore.getState().transactions[0];
      expect(txn.isAnomaly).toBe(true);
      expect(txn.anomalyDismissed).toBe(true);
    });

    it('updates categoryConfidence', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('upd-conf')]);
      useTransactionStore.getState().updateTransaction('upd-conf', {
        categoryConfidence: 0.95,
      });
      const txn = useTransactionStore.getState().transactions[0];
      expect(txn.categoryConfidence).toBe(0.95);
    });

    it('persists reviewReasons when passed in the patch', () => {
      // Reprocess re-categorization computes new review reasons (self_transfer_unresolved,
      // invalid_subtype_category) and must be able to land them via updateTransaction.
      useTransactionStore.getState().addTransactions([makeTransaction('upd-reasons')]);
      useTransactionStore.getState().updateTransaction('upd-reasons', {
        reviewReasons: ['invalid_subtype_category'],
      });
      expect(useTransactionStore.getState().transactions[0].reviewReasons).toContain('invalid_subtype_category');
    });

    it('preserves existing reviewReasons when the patch omits them', () => {
      const seeded = _makeTransaction({ id: 'upd-keep-reasons', reviewReasons: ['low_confidence'] });
      useTransactionStore.getState().addTransactions([seeded]);
      useTransactionStore.getState().updateTransaction('upd-keep-reasons', { description: 'Changed' });
      expect(useTransactionStore.getState().transactions[0].reviewReasons).toEqual(['low_confidence']);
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

    it('selectAll selects all transaction ids', () => {
      useTransactionStore.getState().addTransactions([
        makeTransaction('sel-3'),
        makeTransaction('sel-4'),
      ]);
      useTransactionStore.getState().selectAll();
      expect(useTransactionStore.getState().selectedIds).toEqual(['sel-3', 'sel-4']);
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

  describe('updateCategory', () => {
    it('updates category on matching transaction', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('uc-1')]);
      useTransactionStore.getState().updateCategory('uc-1', 'dining');
      expect(useTransactionStore.getState().transactions[0].category.id).toBe('dining');
    });

    it('is a no-op for nonexistent id', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('uc-2')]);
      useTransactionStore.getState().updateCategory('nonexistent', 'dining');
      expect(useTransactionStore.getState().transactions[0].category.id).toBe('shopping');
    });

    it('sets categorizedBy to Manual by default', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('uc-3')]);
      useTransactionStore.getState().updateCategory('uc-3', 'dining');
      expect(useTransactionStore.getState().transactions[0].categorizedBy).toBe(CategorizedBy.Manual);
    });

    it('sets categorizedBy to Rule when specified', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('uc-4')]);
      useTransactionStore.getState().updateCategory('uc-4', 'groceries', CategorizedBy.Rule);
      expect(useTransactionStore.getState().transactions[0].categorizedBy).toBe(CategorizedBy.Rule);
      expect(useTransactionStore.getState().transactions[0].category.id).toBe('groceries');
    });

    it('sets categorizedBy to AI when specified', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('uc-5')]);
      useTransactionStore.getState().updateCategory('uc-5', 'travel', CategorizedBy.AI);
      expect(useTransactionStore.getState().transactions[0].categorizedBy).toBe(CategorizedBy.AI);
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

  describe('updateTransaction category resolution', () => {
    it('falls back to existing category when update category is neither string nor Category', () => {
      useTransactionStore.getState().addTransactions([makeTransaction('cat-fb')]);
      const originalCategory = useTransactionStore.getState().transactions[0].category;

      // Pass a number as category — neither string nor Category instance
      useTransactionStore.getState().updateTransaction('cat-fb', { category: 42 } as unknown as Partial<Transaction>);

      expect(useTransactionStore.getState().transactions[0].category.id).toBe(originalCategory.id);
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
      expect(txn.transactionSubType).toBe('debt');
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
      expect(txn.transactionSubType).toBe('debt');
      expect(txn.reviewReasons).toContain('classification_unresolved');
      expect(freshStore.getState().bankSummaries).toEqual([]);

      localStorage.removeItem('transaction-storage');
    });
  });
});
