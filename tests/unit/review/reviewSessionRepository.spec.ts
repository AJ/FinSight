import { describe, it, expect, beforeEach, vi } from 'vitest';
import { reviewSessionRepository } from '@/lib/review/reviewSessionRepository';
import { makeTransaction } from '@tests/unit/factories';
import { applyCategorizationResults } from '@/lib/categorization/aiCategorizer';
import { applyVerificationReviewReasons } from '@/lib/review/reviewReasons';
import { SourceType, CategorizedBy, TransactionType } from '@/types';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { verifyStatement } from '@/lib/verification/verificationEngine';
import { recheckReviewTotals } from '@/lib/review/recheckReviewTotals';

describe('reviewSessionRepository', () => {
  it.each([false, true])('reports recovery and gates saved session details (detailed logging: %s)', (detailed) => {
    const key = 'review-session-v1';
    const unreadableSession = 'invalid session data '.repeat(10);
    const origin = '[lib/review/reviewSessionRepository.ts:load]';
    sessionStorage.setItem(key, unreadableSession);
    vi.stubEnv('DEBUG_LOGGING', 'false');
    vi.stubEnv('SENSITIVE_DEBUG_LOGGING', String(detailed));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const detailLog = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      expect(reviewSessionRepository.load()).toBeNull();
      expect(sessionStorage.getItem(key)).toBeNull();
      expect(errorLog.mock.calls).toEqual([[
        origin, 'Could not restore the pending import. Cleared the saved Review session.',
      ]]);
      expect(detailLog.mock.calls).toEqual(detailed ? [[
        origin, 'Review session restore details', { excerpt: unreadableSession.slice(0, 100), error: expect.any(Error) },
      ]] : []);
    } finally {
      errorLog.mockRestore();
      detailLog.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('does not invent verification success when an older session lost its per-field checks', () => {
    const row = makeTransaction({ description: 'Older pending row' });
    const report = verifyStatement('Date||Description||Amount\n15/01/2025||Older pending row||100.00', [row], { kind: 'bank' });
    sessionStorage.setItem('review-session-v1', JSON.stringify({ transactions: [row.toJSON()], currency: row.localCurrency,
      format: 'pdf', statementType: 'bank', fileName: 'older.pdf', parseDate: new Date().toISOString(), warnings: [],
      verificationReport: { ...report, verified: [row.toJSON()], rejected: [], duplicates: [] } }));
    const restored = reviewSessionRepository.load();
    if (!restored?.verificationReport) throw new Error('Older report was discarded');
    const checked = restored.verificationReport.verified[0];
    expect(checked.date).toBeInstanceOf(Date);
    expect(checked.confidence).toBe(0);
    expect(checked.verification).toEqual({ amountMatched: false, dateMatched: false, descriptionMatched: false,
      contextMatched: false, typeMatched: false, dateCheck: 'inconclusive' });
    expect(restored.transactions[0].reviewReasons).not.toContain('date_interpretation_uncertain');
  });
  it('preserves real source-check metadata and Date instances across review reload and totals recheck', () => {
    const row = makeTransaction({ date: '2025-07-04', amount: 100, description: 'Example merchant', sourceLine: 2 })
      .cloneWith({ reviewReasons: ['date_interpretation_uncertain'], sourceDateText: '04/07/2025' });
    const report = verifyStatement('Date||Description||Amount\n04/07/2025||Example merchant||100.00', [row], { kind: 'bank', openingBalance: 200, closingBalance: 100 });
    reviewSessionRepository.save({ transactions: [row], currency: row.localCurrency, format: 'pdf', statementType: 'bank',
      fileName: 'dates.pdf', parseDate: new Date(), warnings: [], verificationReport: report,
      statementSummary: { openingBalance: 200, closingBalance: 100, statementDate: null,
        statementPeriodStart: null, statementPeriodEnd: null, accountNumber: null,
        accountHolderName: null, bankName: null, accountType: null } });
    const restored = reviewSessionRepository.load();
    expect(restored).not.toBeNull();
    if (!restored?.verificationReport) throw new Error('Verification report was lost');
    const checked = [...restored.verificationReport.verified, ...restored.verificationReport.rejected][0];
    expect(checked.date).toBeInstanceOf(Date);
    expect(checked.verification.dateCheck).toBe('inconclusive');
    expect(checked.verification.dateMatched).toBe(false);
    expect(recheckReviewTotals(restored, restored.transactions)?.reconciliation.passed).toBe(true);
    expect(checked.confidence).toBe([...report.verified, ...report.rejected][0].confidence);
  });
  it('persists notice hiding for one review and preserves original date/dismissal on reload', () => {
    const transaction = makeTransaction({ id: 'uncertain-date' }).cloneWith({ sourceDateText: '04/07/2025',
      reviewReasons: [], dismissedReviewReasons: ['date_interpretation_uncertain'] });
    const payload = { transactions: [transaction], currency: transaction.localCurrency, format: 'pdf' as const,
      statementType: 'bank' as const, fileName: 'dates.pdf', parseDate: new Date(), warnings: [] };
    reviewSessionRepository.save({ ...payload, dateNoticeHidden: true });
    expect(reviewSessionRepository.load()?.dateNoticeHidden).toBe(true);
    expect(reviewSessionRepository.load()?.transactions[0].sourceDateText).toBe('04/07/2025');
    expect(reviewSessionRepository.load()?.transactions[0].dismissedReviewReasons).toEqual(['date_interpretation_uncertain']);
    reviewSessionRepository.save({ ...payload, fileName: 'new-import.pdf' });
    expect(reviewSessionRepository.load()?.dateNoticeHidden).toBe(false);
  });
  it.each([true, false])('resolves missing row currency from saved session first (saved currency: %s)', (hasSessionCurrency) => {
    const originalSetting = useSettingsStore.getState().currency;
    const usd = { code: 'USD', symbol: '$', name: 'US Dollar' };
    const eur = { code: 'EUR', symbol: '€', name: 'Euro' };
    useSettingsStore.getState().setCurrency(usd);
    try {
      const explicit = makeTransaction({ id: 'explicit' }).toJSON();
      const missing = { ...explicit, id: 'missing', localCurrency: undefined };
      sessionStorage.setItem('review-session-v1', JSON.stringify({
        transactions: [missing, explicit], currency: hasSessionCurrency ? eur : undefined,
        format: 'csv', statementType: 'bank', fileName: 'test.csv', parseDate: '2025-01-15', warnings: [],
      }));
      const restored = reviewSessionRepository.load()!;
      expect(restored.currency).toEqual(hasSessionCurrency ? eur : usd);
      expect(restored.transactions[0].localCurrency).toEqual(restored.currency);
      expect(restored.transactions[1].toJSON()).toEqual(explicit);
      expect(restored.transactions[0].amount).toBe(explicit.amount);
    } finally {
      useSettingsStore.setState({ currency: originalSetting });
    }
  });
  it('preserves an unresolved decision through verification, session reload and later categorization', () => {
    const base = makeTransaction({ id: 'u', type: 'credit', transactionSubType: 'income', confidence: 0.92 });
    const unresolved = applyCategorizationResults([base], [{ id: 'u', classificationStatus: 'unresolved', source: 'ai' }]);
    reviewSessionRepository.save({
      transactions: applyVerificationReviewReasons(unresolved), currency: base.localCurrency,
      format: 'csv', statementType: 'bank', fileName: 'accounting-test.csv', parseDate: new Date('2025-01-15'), warnings: [],
    });
    const restored = reviewSessionRepository.load()!.transactions[0];
    expect(restored.reviewReasons).toEqual(['classification_unresolved']);
    expect(restored.llmConfidence).toBe(0.92);
    expect(applyCategorizationResults([restored], [{ id: 'u', transactionSubType: 'income', category: 'income', confidence: 0.9, source: 'ai' }])[0]).toBe(restored);
  });

  beforeEach(() => {
    sessionStorage.clear();
  });

  it('retains original categories through repeated autosaves, reloads and row deletion', () => {
    const original = makeTransaction({ id: 'edited', transactionSubType: 'purchase', categorizedBy: CategorizedBy.AI });
    const deleted = makeTransaction({ id: 'deleted', transactionSubType: 'purchase' });
    reviewSessionRepository.save({
      transactions: [original, deleted], currency: original.localCurrency, format: 'csv', statementType: 'bank',
      fileName: 'review.csv', parseDate: new Date('2025-01-15'), warnings: [],
    });
    const initial = reviewSessionRepository.load()!;
    expect(initial.originalCategoryIds).toEqual({ edited: 'shopping', deleted: 'shopping' });
    const corrected = original.cloneWith({ category: 'dining', categorizedBy: CategorizedBy.Manual,
      description: 'Reviewed description', type: TransactionType.Credit, transactionSubType: 'refund' });
    reviewSessionRepository.save({ ...initial, transactions: [corrected] });
    const reloaded = reviewSessionRepository.load()!;
    expect(reloaded.originalCategoryIds).toEqual(initial.originalCategoryIds);
    expect(reloaded.transactions[0].toJSON()).toEqual(corrected.toJSON());
    reviewSessionRepository.save({ ...reloaded, transactions: [corrected.cloneWith({ category: 'shopping' })] });
    expect(reviewSessionRepository.load()!.originalCategoryIds).toEqual(initial.originalCategoryIds);
  });

  it('uses an old session first-loaded categories without reconstructing lost earlier edits', () => {
    const existing = makeTransaction({ id: 'old', transactionSubType: 'purchase' }).cloneWith({
      category: 'dining', categorizedBy: CategorizedBy.Manual,
    });
    sessionStorage.setItem('review-session-v1', JSON.stringify({
      transactions: [existing.toJSON()], currency: existing.localCurrency, format: 'csv', statementType: 'bank',
      fileName: 'old.csv', parseDate: '2025-01-15', warnings: [],
    }));
    const loaded = reviewSessionRepository.load()!;
    expect(loaded.originalCategoryIds).toEqual({ old: 'dining' });
    expect(loaded.transactions[0].toJSON()).toEqual(existing.toJSON());
    reviewSessionRepository.save({ ...loaded, transactions: [existing.cloneWith({ category: 'groceries' })] });
    expect(reviewSessionRepository.load()!.originalCategoryIds).toEqual({ old: 'dining' });
    expect(reviewSessionRepository.load()!.transactions[0].category.id).toBe('groceries');
  });

  it('captures a new import baseline instead of carrying the previous session map', () => {
    for (const id of ['first-import', 'second-import']) {
      const transaction = makeTransaction({ id, transactionSubType: 'purchase' });
      reviewSessionRepository.save({ transactions: [transaction], currency: transaction.localCurrency,
        format: 'csv', statementType: 'bank', fileName: `${id}.csv`, parseDate: new Date('2025-01-15'), warnings: [] });
      expect(reviewSessionRepository.load()!.originalCategoryIds).toEqual({ [id]: 'shopping' });
    }
  });

  it.each([SourceType.Bank, SourceType.CreditCard])('preserves %s source through saved review edits and reload', (sourceType) => {
    const original = makeTransaction({ id: 'review-source', sourceType, transactionSubType: 'purchase' });
    const edited = original.cloneWith({ description: 'Reviewed description', category: 'dining' });
    reviewSessionRepository.save({
      transactions: [edited], currency: edited.localCurrency, format: 'csv', statementType: sourceType,
      fileName: 'test.csv', parseDate: new Date('2025-01-15'), warnings: [],
    });
    expect(reviewSessionRepository.load()!.transactions[0].toJSON()).toEqual(edited.toJSON());
    expect(reviewSessionRepository.load()!.transactions[0].sourceType).toBe(sourceType);
  });


  it('retains unresolved legacy debt_payment evidence while preserving session metadata', () => {
    const transaction = makeTransaction({ id: 'old-review-debt', transactionSubType: 'purchase' }).toJSON();
    const stored = {
      transactions: [{ ...transaction, transactionSubType: 'debt_payment' }],
      currency: transaction.localCurrency, format: 'pdf', statementType: 'bank',
      fileName: 'statement.pdf', parseDate: '2025-06-01T00:00:00.000Z', warnings: ['Existing warning'],
    };
    sessionStorage.setItem('review-session-v1', JSON.stringify(stored));
    const restored = reviewSessionRepository.load()!;
    // B-02's established restoration policy flags unrecoverable classification rather than inventing certainty.
    expect(restored.transactions[0].toJSON()).toEqual({ ...transaction, transactionSubType: 'debt',
      reviewReasons: ['classification_unresolved'], legacyClassification: { subtype: 'debt_payment', category: 'shopping', unresolved: true },
      classificationIssue: { kind: 'unresolved', message: 'The older saved classification could not be recovered safely. Review its subtype and category.' } });
    expect(restored.transactions[0].reviewReasons).not.toContain('date_interpretation_uncertain');
    expect(restored.fileName).toBe(stored.fileName);
    expect(restored.warnings).toEqual(stored.warnings);
    expect(restored.currency).toEqual(stored.currency);
    reviewSessionRepository.save(restored);
    expect(reviewSessionRepository.load()!.transactions[0].toJSON()).toEqual(restored.transactions[0].toJSON());
  });

  it('save stores payload to sessionStorage', () => {
    const payload = {
      transactions: [makeTransaction({ id: '1' })],
      currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      format: 'csv' as const,
      statementType: 'bank' as const,
      fileName: 'test.csv',
      parseDate: new Date('2024-01-15'),
      statementSummary: null,
      warnings: [],
    };
    reviewSessionRepository.save(payload);
    const stored = sessionStorage.getItem('review-session-v1');
    expect(stored).not.toBeNull();
    const parsed = JSON.parse(stored!);
    expect(parsed.transactions).toHaveLength(1);
  });

  it('load retrieves payload with Date objects rehydrated', () => {
    const payload = {
      transactions: [makeTransaction({ id: '1' })],
      currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      format: 'csv' as const,
      statementType: 'bank' as const,
      fileName: 'test.csv',
      parseDate: new Date('2024-01-15'),
      statementSummary: null,
      warnings: ['test warning'],
    };
    reviewSessionRepository.save(payload);
    const loaded = reviewSessionRepository.load();
    expect(loaded).not.toBeNull();
    expect(loaded!.transactions).toHaveLength(1);
    expect(loaded!.parseDate).toEqual(new Date('2024-01-15'));
    expect(loaded!.warnings).toEqual(['test warning']);
  });

  it('load returns null for missing key', () => {
    expect(reviewSessionRepository.load()).toBeNull();
  });

  it('load returns null for corrupted JSON and clears the key', () => {
    sessionStorage.setItem('review-session-v1', 'not json');
    const result = reviewSessionRepository.load();
    expect(result).toBeNull();
    expect(sessionStorage.getItem('review-session-v1')).toBeNull();
  });

  it('clear removes the key', () => {
    reviewSessionRepository.save({
      transactions: [makeTransaction({ id: '1' })],
      currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      format: 'csv' as const,
      statementType: 'bank' as const,
      fileName: 'test.csv',
      parseDate: new Date('2024-01-15'),
      warnings: [],
    });
    reviewSessionRepository.clear();
    expect(sessionStorage.getItem('review-session-v1')).toBeNull();
  });

  it('clears legacy keys on save', () => {
    sessionStorage.setItem('pendingTransactions', '[]');
    sessionStorage.setItem('pendingVerificationReport', '{}');
    reviewSessionRepository.save({
      transactions: [makeTransaction({ id: '1' })],
      currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      format: 'csv' as const,
      statementType: 'bank' as const,
      fileName: 'test.csv',
      parseDate: new Date('2024-01-15'),
      warnings: [],
    });
    expect(sessionStorage.getItem('pendingTransactions')).toBeNull();
    expect(sessionStorage.getItem('pendingVerificationReport')).toBeNull();
  });

  it('clears legacy keys on load', () => {
    sessionStorage.setItem('pendingTransactions', '[]');
    sessionStorage.setItem('review-session-v1', JSON.stringify({
      transactions: [], currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      format: 'csv', statementType: 'bank', fileName: 'x', parseDate: '2024-01-15', warnings: [],
    }));
    reviewSessionRepository.load();
    expect(sessionStorage.getItem('pendingTransactions')).toBeNull();
  });

  it('handles sessionStorage unavailable gracefully', () => {
    const realSessionStorage = globalThis.sessionStorage;
    Object.defineProperty(globalThis, 'sessionStorage', { value: undefined, configurable: true });
    try {
      expect(reviewSessionRepository.load()).toBeNull();
      // save should not throw
      reviewSessionRepository.save({
        transactions: [makeTransaction({ id: '1' })],
        currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
        format: 'csv' as const,
        statementType: 'bank' as const,
        fileName: 'test.csv',
        parseDate: new Date('2024-01-15'),
        warnings: [],
      });
      reviewSessionRepository.clear(); // Should not throw
    } finally {
      Object.defineProperty(globalThis, 'sessionStorage', { value: realSessionStorage, configurable: true });
    }
  });

  it('preserves sourceMetadata when round-tripping through save and load', () => {
    const payload = {
      transactions: [makeTransaction({ id: '1' })],
      currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
      format: 'csv' as const,
      statementType: 'bank' as const,
      fileName: 'test.csv',
      parseDate: new Date('2024-01-15'),
      statementSummary: null,
      verificationReport: {
        verified: [],
        rejected: [],
        duplicates: [],
        reconciliation: { passed: true },
        overallConfidence: 0.95,
      },
      warnings: [],
      sourceMetadata: { sourceFileHash: 'abc123' },
    };
    reviewSessionRepository.save(payload);
    const loaded = reviewSessionRepository.load();
    expect(loaded).not.toBeNull();
    expect(loaded!.sourceMetadata).toEqual({ sourceFileHash: 'abc123' });
    expect(loaded!.verificationReport).toEqual({
      verified: [],
      rejected: [],
      duplicates: [],
      reconciliation: { passed: true },
      overallConfidence: 0.95,
    });
  });
});
