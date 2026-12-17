import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { savedEditOf } from '@tests/unit/savedEditOf';
import { runPostImportJobs } from '@/lib/services/postImportJobService';
import { useTransactionStore } from '@/lib/store/transactionStore';
import '@/lib/anomaly/detector';
import { Category } from '@/models/Category';
import { CategorizedBy, SourceType } from '@/types';
import { makeTransaction } from '@tests/unit/factories';
import type { Transaction } from '@/models/Transaction';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

// Ignore anomaly-only changes: every classification and accounting field must survive.
function accountingState(transaction: Transaction) {
  const json = transaction.toJSON();
  const { isAnomaly, anomalyTypes, anomalyDetails, ...accounting } = json;
  void isAnomaly;
  void anomalyTypes;
  void anomalyDetails;
  return JSON.parse(JSON.stringify(accounting));
}

describe('runPostImportJobs', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    localStorage.clear();
    useTransactionStore.setState({
      transactions: [], selectedIds: [],
    });
    // Any unexpected request must fail, rather than supplying a helpful model response.
    mockFetch.mockRejectedValue(new Error('Post-import must not call the model'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns no jobs when there are no saved transactions', () => {
    expect(runPostImportJobs()).toEqual([]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([SourceType.Bank, SourceType.CreditCard].flatMap(sourceType =>
    [CategorizedBy.AI, CategorizedBy.Rule, CategorizedBy.Keyword, CategorizedBy.Manual]
      .map(categorizedBy => ({ sourceType, categorizedBy }))
  ))('preserves accepted $sourceType / $categorizedBy classifications after repeated imports and refresh', async ({ sourceType, categorizedBy }) => {
    const payment = makeTransaction({
      id: 'accepted-payment', description: 'Card bill payment', amount: 1200,
      sourceType, type: sourceType === SourceType.Bank ? 'debit' : 'credit',
      transactionSubType: 'debt', category: Category.fromId('cc_bill_payment')!,
      categorizedBy, categoryConfidence: 0.95,
    });
    useTransactionStore.getState().addTransactions([payment]);
    const expected = accountingState(useTransactionStore.getState().transactions[0]);
    const observedStates: unknown[] = [];
    const unsubscribe = useTransactionStore.subscribe(state => observedStates.push(accountingState(state.transactions[0])));
    try {
      expect(runPostImportJobs()).toEqual(['anomaly_detection']);
      await vi.advanceTimersByTimeAsync(15000);
      const later = makeTransaction({
        id: 'later-purchase', description: 'Unrelated purchase', amount: 20,
        sourceType, transactionSubType: 'purchase', category: Category.fromId('shopping')!,
      });
      useTransactionStore.getState().addTransactions([later]);
      expect(runPostImportJobs()).toEqual(['anomaly_detection']);
      await vi.advanceTimersByTimeAsync(15000);

      expect(mockFetch).not.toHaveBeenCalled();
      expect(observedStates.length).toBeGreaterThan(0);
      for (const snapshot of observedStates) expect(snapshot).toEqual(expected);
      expect(accountingState(useTransactionStore.getState().transactions[0])).toEqual(expected);
      const persisted = JSON.parse(localStorage.getItem('transaction-storage')!);
      expect(persisted.state.transactions[0].transactionSubType).toBe('debt');
      expect(persisted.state.transactions[0].category).toBe('cc_bill_payment');
      await useTransactionStore.persist.rehydrate();
      expect(accountingState(useTransactionStore.getState().transactions[0])).toEqual(expected);
      expect(useTransactionStore.getState().transactions).toHaveLength(2);
    } finally {
      unsubscribe();
    }
  });

  it('preserves a manual correction between consecutive post-import scans', async () => {
    const original = makeTransaction({ transactionSubType: 'purchase' });
    useTransactionStore.setState({ transactions: [original] });
    expect(runPostImportJobs()).toEqual(['anomaly_detection']);
    useTransactionStore.getState().editTransaction(original, { ...savedEditOf(original), category: 'groceries' });
    expect(runPostImportJobs()).toEqual(['anomaly_detection']);
    await vi.advanceTimersByTimeAsync(15000);
    expect(useTransactionStore.getState().transactions[0].toJSON())
      .toMatchObject({ category: 'groceries', categorizedBy: 'manual' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('runs anomaly detection and updates transaction anomaly flags', async () => {
    // Create multiple expense transactions to same merchant within 24h to trigger frequency anomaly.
    // The detector uses real logic, so we need transactions that will actually trigger an anomaly.
    const sameMerchant = 'Amazon Purchase';
    const shopping = Category.fromId('shopping')!;
    const mk = (id: string, hour: number) => makeTransaction({
      id,
      date: new Date(`2024-01-15T${String(hour).padStart(2, '0')}:00:00`),
      description: sameMerchant,
      merchant: sameMerchant,
      amount: 50,
      type: 'debit',
      transactionSubType: 'purchase',
      category: shopping,
    });
    const tx1 = mk('a1', 10);
    const tx2 = mk('a2', 12);
    const tx3 = mk('a3', 14);
    const tx4 = mk('a4', 16);
    const tx5 = mk('a5', 18);

    useTransactionStore.setState({ transactions: [tx1, tx2, tx3, tx4, tx5] });

    const jobs = runPostImportJobs();
    expect(jobs).toContain('anomaly_detection');

    // Import and saved edits now use the same synchronous store refresh.
    await vi.advanceTimersByTimeAsync(1000);

    const updated = useTransactionStore.getState().transactions;
    // At least one transaction should have anomaly flags set
    const anomalies = updated.filter((t) => t.isAnomaly === true);
    expect(anomalies.length).toBeGreaterThan(0);
  });
});


describe('post-import job error recovery through native storage', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs(); });
  it.each([false, true])('reports a storage failure with sensitive logging %s and keeps accepted classifications', async sensitive => {
    vi.stubEnv('DEBUG_LOGGING', 'false');
    vi.stubEnv('SENSITIVE_DEBUG_LOGGING', String(sensitive));
    vi.useFakeTimers();
    const row = makeTransaction({ id: 'accepted', category: Category.fromId('groceries'), transactionSubType: 'purchase', categorizedBy: CategorizedBy.Manual });
    useTransactionStore.setState({ transactions: [row] });
    const before = accountingState(row);
    const normalWrite = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, key, value) {
      if (this === localStorage && key === 'transaction-storage') throw new DOMException('Quota reached', 'QuotaExceededError');
      return normalWrite.call(this, key, value);
    });
    const errors = vi.spyOn(console, 'error');
    expect(runPostImportJobs()).toEqual(['anomaly_detection']);
    await vi.advanceTimersByTimeAsync(1000);
    expect(errors).toHaveBeenCalledTimes(1);
    const [origin, event, reported] = errors.mock.calls[0];
    expect(origin).toBe('[lib/services/postImportJobService.ts:runStoredTransactionAnomalyDetection]');
    if (sensitive) {
      expect(event).toBe('AnomalyDetection');
      if (!(reported instanceof Error) || !(reported.cause instanceof AggregateError)) throw new Error('Expected save and rollback failure evidence');
      expect(reported.message).toContain('previous values were restored');
      expect(reported.cause.errors).toHaveLength(2);
      expect(reported.cause.errors.every((error: unknown) => error instanceof DOMException && error.name === 'QuotaExceededError')).toBe(true);
    } else {
      expect(errors.mock.calls[0]).toEqual([origin, 'Error details withheld; sensitive logging is disabled.']);
    }
    expect(accountingState(useTransactionStore.getState().transactions[0])).toEqual(before);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
