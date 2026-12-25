import { v4 as uuidv4 } from 'uuid';
import { TransactionType } from './TransactionType';
import { Category } from './Category';
import { CategorizedBy } from './CategorizedBy';
import { SourceType } from './SourceType';
import { AnomalyType } from './AnomalyType';
import { AnomalyDetails } from './AnomalyDetails';
import { Currency } from '@/types';
import { ExtractedTransaction } from '@/types/extractedTransaction';
import { getCurrencyByCode } from '@/lib/currencyFormatter';
import { defaultSubtype } from '@/lib/classification/subtypeCategories';
import type { ReviewReason } from '@/lib/review/reviewReasons';
import { restoreReviewFlags } from '@/lib/review/reviewReasons';
import { parseDate, readSourceDateText } from '@/lib/parsers/dateParser';
import { checkExtractedTransactionFields } from '@/lib/validation/extractedTransactionFields';

/** Validate new writes without rejecting legacy source-less records during restoration. */
export function assertValidTransactionSource(source: unknown): asserts source is SourceType {
  if (source !== SourceType.Bank && source !== SourceType.CreditCard) {
    throw new Error('Transaction source must be "bank" or "credit_card".');
  }
}

import { type TransactionSubType, type LegacyClassificationEvidence } from './TransactionSubType';
import { migrateTransactionCategories } from '@/lib/analytics/migration';
export { TRANSACTION_SUB_TYPES, DEBIT_SUB_TYPES, CREDIT_SUB_TYPES, normalizeTransactionSubType } from './TransactionSubType';
export type { TransactionSubType, LegacyClassificationEvidence } from './TransactionSubType';

// Subtype definitions (spec §4). Direction is in parentheses; "either" means the
// subtype is valid in both directions, with direction picking the flavor.
//   purchase      (debit)  — buying goods/services; the core spending.
//   bank_charge   (debit)  — bank/issuer charges (late fee, annual fee, service fee).
//   charge        (debit)  — non-bank charges: taxes (GST/VAT/TDS) and forex/conversion (FCY, DCC).
//   refund        (credit) — money back for a returned purchase or charge.
//   income        (credit) — salary / general earnings.
//   interest      (either) — earned (credit) or charged (debit).
//   rewards       (credit) — money-credit rewards only: cashback, statement credit on redemption.
//   withdrawal    (debit)  — cash taken out at an ATM.
//   debt          (either) — borrowing received or debt repaid; source and direction distinguish card payments.
//   investment    (either) — investments/lending made or proceeds received; dividends use their own category.
//   self_transfer (either) — money between the user's own accounts.
//   adjustment    (either) — bank correction / none-of-the-above.

export function formatSubType(subType: string): string {
  return subType.charAt(0).toUpperCase() + subType.slice(1).replace(/_/g, " ");
}

export interface ClassificationIssue {
  kind: 'unresolved' | 'category-conflict' | 'omitted' | 'invalid' | 'truncated' | 'failed' | 'oversized';
  message: string;
}

/** Stored transaction. Transaction.fromJSON resolves the category ID on restoration. */
export interface TransactionJSON {
  id: string;
  date: string;
  description: string;
  amount: number;
  type: TransactionType;
  category: string; // Category ID (look up via Category.fromId() to get Category object)
  balance?: number;
  merchant?: string;
  originalText?: string;
  categoryConfidence?: number;
  reviewReasons?: ReviewReason[];
  categorizedBy?: CategorizedBy;
  sourceType?: SourceType;
  statementId?: string;
  cardIssuer?: string;
  cardLastFour?: string;
  cardHolder?: string;
  localCurrency: Currency;       // Currency of the account/card (always set)
  originalCurrency?: Currency;    // Original currency for international transactions
  originalAmount?: number;        // Amount in original currency (for international)
  isInternational: boolean;       // True if this is an international transaction
  transactionSubType?: TransactionSubType;
  suggestedCategory?: string;     // LLM's category suggestion (used as initial category)
  isAnomaly?: boolean;
  anomalyTypes?: AnomalyType[];
  anomalyDetails?: AnomalyDetails;
  anomalyDismissed?: boolean;
  dismissedAnomalyTypes?: AnomalyType[];
  llmConfidence?: number;           // Extraction confidence; persisted under this legacy key until DW-23 is resumed.
  verificationConfidence?: number;  // Our verification confidence (0.0-1.0)
  sourceFileHash?: string;          // SHA-256 hash of the source file for duplicate detection
  sourceLine?: number;              // 1-based statement line this row was extracted from
  sourceDateText?: string;          // model-copied source date; not an automatic verification
  classificationIssue?: ClassificationIssue;
  /** Saved-row acknowledgements, retained so users can restore review flags. */
  dismissedReviewReasons?: ReviewReason[];
  /** Original saved classification retained during compatibility conversion. */
  legacyClassification?: LegacyClassificationEvidence;
}

/**
 * Transaction class representing a financial transaction.
 * Use Transaction.fromJSON() to deserialize from storage.
 */
export class Transaction {
  public readonly localCurrency: Currency;

  constructor(
    public readonly id: string,
    public readonly date: Date,
    public readonly description: string,
    public readonly amount: number,
    public readonly type: TransactionType,
    public category: Category,
    public readonly balance?: number,
    public readonly merchant?: string,
    public readonly originalText?: string,
    public categoryConfidence?: number,
    public categorizedBy?: CategorizedBy,
    public readonly sourceType?: SourceType,
    public readonly statementId?: string,
    public readonly cardIssuer?: string,
    public readonly cardLastFour?: string,
    public readonly cardHolder?: string,
    localCurrency?: Currency,
    public readonly originalCurrency?: Currency,
    public readonly originalAmount?: number,
    public readonly isInternational: boolean = false,
    public isAnomaly?: boolean,
    public anomalyTypes?: AnomalyType[],
    public anomalyDetails?: AnomalyDetails,
    public anomalyDismissed?: boolean,
    // PDF extraction marks its placeholder as inferred. Tabular imports awaiting
    // classification and unresolved saved records can have no subtype.
    public readonly transactionSubType?: TransactionSubType,
    // LLM's suggested category (used as initial category, can be overridden)
    public readonly suggestedCategory?: string,
    // Confidence scores
    // EXTRACTION confidence — the extraction LLM's confidence in the transaction. Preserved
    // end-to-end. Classification certainty is carried by reviewReasons, not this score.
    public readonly llmConfidence?: number, // Extraction confidence; constructor retains the saved field name.
    public readonly verificationConfidence?: number,  // Our verification confidence (0.0-1.0)
    // Source file hash for duplicate detection
    public readonly sourceFileHash?: string,
    // Review reasons from the verification/categorization engines (spec §6). A row carries
    // ALL its reasons at once (hard + advisory can coexist). Empty = clean. Hard reasons
    // block import; unresolved legacy restoration can also flag saved rows.
    public readonly reviewReasons: ReviewReason[] = [],
    // Statement line this row was extracted from (row-identity spec §2/§7): the
    // chunk-overlap collapse key and the verification line-check locator. Undefined
    // for CSV/XLS rows and PDF rows where the model did not echo a number.
    public readonly sourceLine?: number,
    public readonly classificationIssue?: ClassificationIssue,
    public readonly dismissedReviewReasons: ReviewReason[] = [],
    public readonly legacyClassification?: LegacyClassificationEvidence,
    public readonly sourceDateText?: string,
    public readonly dismissedAnomalyTypes: AnomalyType[] = [],
  ) {
    if (!localCurrency ||
        typeof localCurrency.code !== 'string' || !localCurrency.code.trim() ||
        typeof localCurrency.symbol !== 'string' || !localCurrency.symbol.trim() ||
        typeof localCurrency.name !== 'string' || !localCurrency.name.trim()) {
      throw new Error('Transaction currency is required. Supply the recorded currency or configured base currency.');
    }
    this.localCurrency = localCurrency;
  }

  // Direction getters (from TransactionType)
  get isCredit(): boolean {
    return this.type === TransactionType.Credit;
  }
  get isDebit(): boolean {
    return this.type === TransactionType.Debit;
  }

  // Signed amount for calculations (negative for debits)
  get signedAmount(): number {
    return this.isDebit ? -this.amount : this.amount;
  }

  toJSON(): TransactionJSON {
    return {
      id: this.id,
      date: this.date.toISOString(),
      description: this.description,
      amount: this.amount,
      type: this.type,
      category: this.category.id,
      balance: this.balance,
      merchant: this.merchant,
      originalText: this.originalText,
      categoryConfidence: this.categoryConfidence,
      reviewReasons: this.reviewReasons,
      categorizedBy: this.categorizedBy,
      sourceType: this.sourceType,
      statementId: this.statementId,
      cardIssuer: this.cardIssuer,
      cardLastFour: this.cardLastFour,
      cardHolder: this.cardHolder,
      localCurrency: this.localCurrency,
      originalCurrency: this.originalCurrency,
      originalAmount: this.originalAmount,
      isInternational: this.isInternational,
      transactionSubType: this.transactionSubType,
      suggestedCategory: this.suggestedCategory,
      isAnomaly: this.isAnomaly,
      anomalyTypes: this.anomalyTypes,
      anomalyDetails: this.anomalyDetails,
      anomalyDismissed: this.anomalyDismissed,
      ...(this.dismissedAnomalyTypes.length ? { dismissedAnomalyTypes: this.dismissedAnomalyTypes } : {}),
      llmConfidence: this.llmConfidence, // Persist extraction confidence under the existing storage key.
      verificationConfidence: this.verificationConfidence,
      sourceFileHash: this.sourceFileHash,
      sourceLine: this.sourceLine,
      sourceDateText: this.sourceDateText,
      classificationIssue: this.classificationIssue,
      dismissedReviewReasons: this.dismissedReviewReasons.length ? this.dismissedReviewReasons : undefined,
      ...(this.legacyClassification ? { legacyClassification: this.legacyClassification } : {}),
    };
  }

  /**
   * Create a new Transaction with specified field overrides.
   * Lighter than manual toJSON/fromJSON spread at call sites.
   */
  cloneWith(updates: Partial<TransactionJSON>): Transaction {
    return Transaction.fromJSON({ ...this.toJSON(), ...updates });
  }

  static fromJSON(json: Omit<TransactionJSON, 'localCurrency' | 'transactionSubType' | 'category'> & {
    localCurrency?: Currency; transactionSubType?: string; category?: string | { id: string };
  }, fallbackCurrency?: Currency): Transaction {
    const restored = migrateTransactionCategories(json);
    const category = Category.fromId(restored.categoryId) ?? Category.fromId(Category.DEFAULT_ID)!;
    const mappedSubType = restored.transactionSubType;
    const fallback = defaultSubtype(json.type === 'credit' ? TransactionType.Credit : TransactionType.Debit);
    const inferred = {
      // Explicitly unresolved old receipts do not acquire an Income/Purchase purpose.
      transactionSubType: restored.unresolved ? mappedSubType : mappedSubType ?? fallback.transactionSubType,
      llmConfidence: json.llmConfidence, // Preserve the extraction score when restoring saved records.
    };
    // Older saved rows used an extraction score of zero to signal an inferred subtype.
    const legacyInferred = json.reviewReasons === undefined && json.llmConfidence === 0 &&
      json.categorizedBy !== CategorizedBy.Manual && json.categorizedBy !== CategorizedBy.Rule &&
      json.categorizedBy !== CategorizedBy.AI;
    const flags = restoreReviewFlags(json, restored.unresolved ? 'unresolved'
      : !mappedSubType || legacyInferred ? 'inferred' : undefined);

    return new Transaction(
      json.id,
      new Date(json.date),
      json.description,
      Math.abs(json.amount),
      json.type,
      category,
      json.balance,
      json.merchant,
      json.originalText,
      json.categoryConfidence,
      json.categorizedBy,
      json.sourceType,
      json.statementId,
      json.cardIssuer,
      json.cardLastFour,
      json.cardHolder,
      json.localCurrency ?? fallbackCurrency,
      json.originalCurrency,
      json.originalAmount,
      json.isInternational ?? false,
      json.isAnomaly,
      json.anomalyTypes,
      json.anomalyDetails,
      json.anomalyDismissed,
      inferred.transactionSubType, // canonical purpose, or explicitly unresolved legacy data
      json.suggestedCategory,
      inferred.llmConfidence, // Pass the restored extraction confidence through unchanged.
      json.verificationConfidence,
      json.sourceFileHash,
      flags.reviewReasons,
      json.sourceLine,
      restored.unresolved ? json.classificationIssue ?? { kind: 'unresolved', message: 'The older saved classification could not be recovered safely. Review its subtype and category.' } : json.classificationIssue,
      flags.dismissedReviewReasons,
      restored.legacyClassification,
      readSourceDateText(json.sourceDateText),
      json.dismissedAnomalyTypes ?? [],
    );
  }
  /**
    * Create Transaction from LLM-extracted data.
    *
    * @param extracted - Raw LLM output (DTO)
    * @param settingsCurrency - User's configured currency
    * @param sourceType - Source of the transaction (Bank or Credit Card)
    * @param validatedDate - Date already parsed by validation; omitted direct callers use the shared app parser
    * @throws If the supplied Date, or the extracted date when none is supplied, is invalid or unsupported
    * @returns New Transaction instance
    */
  static fromExtracted(
    extracted: ExtractedTransaction,
    settingsCurrency: Currency,
    sourceType: SourceType,
    validatedDate?: Date,
    ): Transaction {
      const fields = checkExtractedTransactionFields(extracted);
      if (!fields.ok) throw new Error(`Invalid extracted transaction: ${fields.errors.join('; ')}`);
      // PDF production callers pass the date already checked by validation.
      // Direct callers use the same app parser, never native string-format guessing.
      const date = validatedDate ?? (typeof extracted.date === 'string' ? parseDate(extracted.date) : null);
      if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
        throw new Error('Extracted transaction date must be a supported, valid date');
      }
      const category = Category.fromId('other') ?? Category.fromId(Category.DEFAULT_ID)!;
      const txnType = fields.type;
      const inferredSubtype = defaultSubtype(txnType);
      const extractedLocalCurrency = extracted.localCurrency
        ? getCurrencyByCode(extracted.localCurrency.trim().toUpperCase())
        : undefined;
      const extractedOriginalCurrency = extracted.originalCurrency
        ? getCurrencyByCode(extracted.originalCurrency.trim().toUpperCase())
        : undefined;

      // Extraction does not confirm subtype. Keep a safe placeholder marked inferred
      // until classification or explicit review confirms it; preserve extraction confidence.
      return new Transaction(
        uuidv4(), // id
        new Date(date.getTime()), // clone the validated date, without parsing the source string again
        extracted.description, // description
        Math.abs(extracted.amount), // amount
        txnType, // type
        category, // category
        // This is the bank's balance after this row, never a statement endpoint.
        sourceType === SourceType.Bank ? extracted.balance ?? undefined : undefined,
        typeof extracted.merchant === 'string'
          ? extracted.merchant.trim().replace(/\s+/g, ' ') || undefined
          : undefined,
        extracted.description, // originalText
        undefined, // categoryConfidence
        undefined, // categorizedBy
        sourceType, // sourceType
        undefined, // statementId
        undefined, // cardIssuer
        undefined, // cardLastFour
        undefined, // cardHolder
        extractedLocalCurrency ?? settingsCurrency, // localCurrency
        extractedOriginalCurrency, // originalCurrency
        extracted.originalAmount, // originalAmount
        extracted.isInternationalTransaction ?? false, // isInternational
        undefined, // isAnomaly
        undefined, // anomalyTypes
        undefined, // anomalyDetails
        undefined, // anomalyDismissed
        inferredSubtype.transactionSubType, // unconfirmed placeholder until classification
        undefined, // suggestedCategory
        fields.confidence, // Store the checked score under the existing llmConfidence key.
        undefined, // verificationConfidence
        undefined, // sourceFileHash — stamped by the post-review pipeline
        restoreReviewFlags({}, 'inferred').reviewReasons,
        extracted.sourceLine, // statement line (row identity)
        undefined, // classificationIssue
        [], // dismissedReviewReasons
        undefined, // legacyClassification
        readSourceDateText(extracted.sourceDateText),
      );
   }
}
