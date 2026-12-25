import { Category } from "@/models";
import type { TransactionSubType } from "@/models/Transaction";
import { TransactionType } from "@/models/TransactionType";
import type { SourceType } from "@/models/SourceType";
import { categoriesFor } from "@/lib/classification/subtypeCategories";

export function categorizeTransaction(
  description: string,
  transactionSubType: TransactionSubType | undefined,
  direction: TransactionType,
  source: SourceType | undefined,
): string {
  // A subtype is required. Keyword matching is constrained to the categories valid
  // for the subtype, and every Transaction carries one (defaultSubtype fills it at
  // construction for every extraction/import path). Reaching here without a subtype
  // is a bug — fail loudly instead of guessing against the full category list, which
  // only ever produced arbitrary, often-wrong categories on impossible input.
  if (!transactionSubType) {
    throw new Error(
      "categorizeTransaction requires a transactionSubType but received none. " +
        "Every Transaction must carry a subtype (see defaultSubtype).",
    );
  }

  const lowerDesc = description.toLowerCase();

  // First-match-wins on keyword inclusion, scanning the categories valid for this
  // subtype in their defined order. The first category whose keyword appears in the
  // description wins. Known limitation of the keyword fallback (0.3 confidence).
  const candidates = categoriesFor(transactionSubType, direction, source);

  for (const category of candidates) {
    for (const keyword of category.keywords) {
      if (lowerDesc.includes(keyword.toLowerCase())) return category.id;
    }
  }

  // No keyword match: return a category valid for the subtype — prefer 'other'
  // (the misc bucket) when it is valid for this subtype, else the first valid
  // category. If no combination is permitted, return only a placeholder; the caller
  // must keep keyword results inferred and blocked, never confirmed classifications.
  if (candidates.length === 0) return Category.DEFAULT_ID;
  return candidates.some((c) => c.id === Category.DEFAULT_ID)
    ? Category.DEFAULT_ID
    : candidates[0].id;
}
