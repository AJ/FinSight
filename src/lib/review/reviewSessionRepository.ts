import { Transaction } from "@/types";
import type { ReviewSessionPayload } from "@/lib/pipelines/types";
import type { Summary } from "@/lib/parsers/extractSummary";
import { debugError, debugSensitive } from "@/lib/utils/debug";
import { useSettingsStore } from "@/lib/store/settingsStore";
import type { VerificationReport, VerifiedTransaction } from '@/lib/verification/verificationEngine';

type StoredTransaction = ReturnType<Transaction['toJSON']>;
type StoredVerified = StoredTransaction & Partial<Pick<VerifiedTransaction, 'confidence' | 'verification' | 'evidenceAnchor'>>;
type StoredVerificationReport = Omit<VerificationReport, 'verified' | 'rejected' | 'duplicates'> & {
  verified: StoredVerified[]; rejected: StoredVerified[]; duplicates: StoredTransaction[];
};

function serializeVerification(report: VerificationReport | undefined): StoredVerificationReport | undefined {
  if (!report) return undefined;
  const serialize = (rows: VerifiedTransaction[]) => rows.map(row => ({ ...row.toJSON(),
    confidence: row.confidence, verification: row.verification, evidenceAnchor: row.evidenceAnchor }));
  return { ...report, verified: serialize(report.verified), rejected: serialize(report.rejected),
    duplicates: report.duplicates.map(row => row.toJSON()) };
}

function restoreVerification(report: StoredVerificationReport | undefined, currency: ReviewSessionPayload['currency']): VerificationReport | undefined {
  if (!report) return undefined;
  const restore = (row: StoredVerified): VerifiedTransaction => {
    const checks = row.verification;
    const retained = checks && [checks.amountMatched, checks.dateMatched, checks.descriptionMatched,
      checks.contextMatched, checks.typeMatched].every(value => typeof value === 'boolean');
    return Object.assign(Transaction.fromJSON(row, currency), {
      confidence: typeof row.confidence === 'number' && Number.isFinite(row.confidence) ? row.confidence : 0,
      evidenceAnchor: row.evidenceAnchor,
      // Older serialization called Transaction.toJSON and discarded these extra fields.
      // Missing historical checks must not become invented verification success.
      verification: retained ? checks : { amountMatched: false, dateMatched: false, descriptionMatched: false,
        contextMatched: false, typeMatched: false, dateCheck: 'inconclusive' as const },
    });
  };
  return { ...report, verified: report.verified.map(restore), rejected: report.rejected.map(restore),
    duplicates: report.duplicates.map(row => Transaction.fromJSON(row, currency)) };
}

const REVIEW_SESSION_KEY = "review-session-v1";
const LEGACY_REVIEW_KEYS = ["pendingTransactions", "pendingVerificationReport"] as const;

interface ReviewSessionPayloadJSON {
  transactions: ReturnType<Transaction["toJSON"]>[];
  originalCategoryIds?: ReviewSessionPayload["originalCategoryIds"];
  currency: ReviewSessionPayload["currency"];
  format: ReviewSessionPayload["format"];
  statementType: ReviewSessionPayload["statementType"];
  fileName: string;
  parseDate: string;
  statementSummary?: Summary | null;
  verificationReport?: StoredVerificationReport;
  warnings: string[];
  dateNoticeHidden?: boolean;
  sourceMetadata?: ReviewSessionPayload["sourceMetadata"];
}

function canUseSessionStorage(): boolean {
  return typeof window !== "undefined" && typeof sessionStorage !== "undefined";
}

function clearLegacyKeys(): void {
  if (!canUseSessionStorage()) {
    return;
  }

  for (const key of LEGACY_REVIEW_KEYS) {
    sessionStorage.removeItem(key);
  }
}

export const reviewSessionRepository = {
  save(payload: ReviewSessionPayload): void {
    if (!canUseSessionStorage()) {
      return;
    }

    clearLegacyKeys();

    const serialized: ReviewSessionPayloadJSON = {
      transactions: payload.transactions.map((transaction) => transaction.toJSON()),
      originalCategoryIds: payload.originalCategoryIds ?? Object.fromEntries(
        payload.transactions.map((transaction) => [transaction.id, transaction.category.id]),
      ),
      currency: payload.currency,
      format: payload.format,
      statementType: payload.statementType,
      fileName: payload.fileName,
      parseDate: payload.parseDate.toISOString(),
      statementSummary: payload.statementSummary,
      verificationReport: serializeVerification(payload.verificationReport),
      warnings: payload.warnings,
      dateNoticeHidden: payload.dateNoticeHidden,
      sourceMetadata: payload.sourceMetadata,
    };

    sessionStorage.setItem(REVIEW_SESSION_KEY, JSON.stringify(serialized));
  },

  load(): ReviewSessionPayload | null {
    if (!canUseSessionStorage()) {
      return null;
    }

    clearLegacyKeys();

    const stored = sessionStorage.getItem(REVIEW_SESSION_KEY);
    if (!stored) {
      return null;
    }

    try {
      const parsed = JSON.parse(stored) as ReviewSessionPayloadJSON;
      const currency = parsed.currency ?? useSettingsStore.getState().currency;
      const transactions = parsed.transactions.map((transaction) => Transaction.fromJSON(transaction, currency));
      return {
        transactions,
        originalCategoryIds: parsed.originalCategoryIds ?? Object.fromEntries(
          transactions.map((transaction) => [transaction.id, transaction.category.id]),
        ),
        currency,
        format: parsed.format,
        statementType: parsed.statementType,
        fileName: parsed.fileName,
        parseDate: new Date(parsed.parseDate),
        statementSummary: parsed.statementSummary,
        verificationReport: restoreVerification(parsed.verificationReport, currency),
        warnings: parsed.warnings ?? [],
        dateNoticeHidden: parsed.dateNoticeHidden === true,
        sourceMetadata: parsed.sourceMetadata,
      };
    } catch (error) {
      sessionStorage.removeItem(REVIEW_SESSION_KEY);
      const origin = { file: 'lib/review/reviewSessionRepository.ts', method: 'load' };
      debugError(origin, 'Could not restore the pending import. Cleared the saved Review session.');
      debugSensitive(origin, 'Review session restore details', { excerpt: stored.slice(0, 100), error });
      return null;
    }
  },

  clear(): void {
    if (!canUseSessionStorage()) {
      return;
    }

    sessionStorage.removeItem(REVIEW_SESSION_KEY);
    clearLegacyKeys();
  },
};
