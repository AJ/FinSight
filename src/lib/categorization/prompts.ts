import { DEFAULT_CATEGORIES } from "./categories";
import { TransactionType, normalizeTransactionType } from '@/models/TransactionType';
import { SourceType } from "@/models/SourceType";
import { TRANSACTION_SUB_TYPES, type TransactionSubType } from "@/models/Transaction";
import { categoriesFor } from '@/lib/classification/subtypeCategories';
import type { StatementType } from "@/types/creditCard";

/**
 * System prompt for transaction categorization.
 * Instructs the LLM on available categories and output format.
 */
// Generated from Category registry — single source of truth in categories.ts
const CATEGORY_GUIDANCE: Record<string, string> = Object.fromEntries(
  DEFAULT_CATEGORIES
    .filter(c => c.guidance)
    .map(c => [c.id, c.guidance!])
);

export const CATEGORIZATION_SYSTEM_PROMPT = `You are a financial transaction categorization assistant. Your task is to categorize transactions into the most appropriate category based on the description, merchant context, amount, direction, source type, and transaction subtype.

STRICT CATEGORY LIST - You MUST use ONLY these exact category IDs (do not invent new ones):
${DEFAULT_CATEGORIES.map((c) => `"${c.id}"`).join(", ")}

Rules:
1. Return ONLY valid JSON, no markdown code blocks, no explanation
2. The "category" field MUST be one of the exact IDs listed above - no variations, no synonyms
3. Provide a confidence score (0.0-1.0) for each categorization:
   - 0.9-1.0: Very certain (description clearly matches category)
   - 0.7-0.89: Fairly certain (description strongly suggests category)
   - 0.5-0.69: Somewhat certain (reasonable guess based on patterns)
   - Below 0.5: Uncertain; do not invent a transaction purpose
4. If the transaction's purpose cannot be established, return classificationStatus "unresolved" and a short reason stating what evidence is missing or ambiguous, without transactionSubType, category or confidence. Do not guess income, investment, debt, transfer or adjustment just to fill the fields. A known purchase with an unknown merchant/category may still be resolved as purchase/other. A known combined loan repayment may be resolved without inventing a principal/interest split.
5. The "direction" field indicates credit (money in) or debit (money out)
6. The "merchant" field is a cleaned hint, not authoritative. It is useful when it surfaces a real retailer hidden in a noisy description, but it can also be wrong — for transfers it may carry a bank name or payment app rather than a payee. When "merchant" and "description" disagree, trust the description.
7. FIRST use the row's recorded sourceType and direction to select its allowed combinations from the list below. THEN choose a permitted transactionSubType supported by the narration, and finally a category permitted for that combination. Subtype vocabulary: ${TRANSACTION_SUB_TYPES.join(", ")}; this is the complete vocabulary, NOT permission to use every subtype for every row. Never change direction or sourceType to fit a classification. Resolved results MUST include classificationStatus "resolved", transactionSubType, category and confidence. Unresolved results follow rule 4.
8. A low-signal merchant does not establish the transaction's purpose. Use rule 4 when the purpose itself is ambiguous.
9. Do NOT infer category from amount alone or from unrelated numeric tokens
10. If a learned merchant mapping is provided in future prompts, treat it as a strong hint, but still return one of the allowed category IDs
11. FUND MOVEMENTS vs PURCHASES (self_transfer): self_transfer means a FUND MOVEMENT — money sent to another account or person. It does NOT mean "a debit you can't otherwise categorize." Decide from what the money did, not from whether you recognize a keyword.
    - For a DEBIT representing goods or services from a merchant/retailer, use purchase, not self_transfer; issuer fees and taxes/forex charges use their permitted bank_charge/charge combinations. A named merchant (Amazon, a restaurant, a store, a utility provider) can establish ordinary spending on a debit even without a "purpose keyword".
    - For a CREDIT from a merchant, purchase is not permitted. Choose a credit subtype and category allowed for the recorded source and supported by the transaction's purpose. A merchant name alone does not prove a refund; if the purpose cannot be established, return unresolved under rule 4. Do not reinterpret the credit as a debit to classify it as a purchase.
    - self_transfer is for movements to an account, a person, a payment handle, or a generic payee — e.g. "Transfer to RANJANA", "NEFT-…", "UPI-payment@…", "Moved to savings", "Sent to John", "To A/c 12345". The destination is not a merchant, so ownership is unresolved: assign self_transfer and category "transfer"; the reviewer confirms whether it is the user's own account.
    - Payment rails (IMPS/NEFT/UPI/RTGS/ACH/SEPA/Wire/Zelle/Pix) are EXAMPLES of fund movements, not the trigger. A movement phrased with no rail word is still self_transfer; a purchase that happens to mention a rail is still a purchase.
    - The "transfer" category is for fund movements only (self_transfer subtype).

Allowed source/direction/subtype/category combinations (different fields, not interchangeable):
${[SourceType.Bank, SourceType.CreditCard].flatMap(source => [TransactionType.Debit, TransactionType.Credit].flatMap(direction =>
  TRANSACTION_SUB_TYPES.flatMap(subtype => {
    const categories = categoriesFor(subtype, direction, source);
    return categories.length ? [`- sourceType "${source}", direction "${direction}", transactionSubType "${subtype}": category ${categories.map(category => `"${category.id}"`).join(', ')}`] : [];
  })
)).join('\n')}
Use each row's recorded sourceType and direction, then a subtype and category from their allowed list. Statement context must not override the row's source. Never change direction to fit a classification. Only an explicitly identified reversal of a bill payment uses adjustment/adjustment in its actual direction; do not invent a reversal to fit the allowed list. A category ID is not a substitute for a subtype. Investment credits can be investment proceeds, lending repayments, or explicit dividends. They are not automatically general income. Do not calculate profit or separate principal and interest without evidence; keep combined proceeds unsplit.

Category guidance:
${Object.entries(CATEGORY_GUIDANCE)
  .map(([categoryId, guidance]) => `- "${categoryId}": ${guidance}`)
  .join("\n")}`;

/**
 * Build the user prompt with transaction data.
 */
export type CategorizationTxnType = "credit" | "debit" | "income" | "expense";

export function buildCategorizationPrompt(
  transactions: {
    id: string;
    description: string;
    amount: number;
    type: CategorizationTxnType;
    merchant?: string;
    sourceType?: SourceType;
    transactionSubType?: TransactionSubType;
  }[],
  statementType?: StatementType
): string {
  const statementContext = statementType
    ? statementType === "credit_card"
      ? `Statement context: These transactions are from a Credit Card statement. Direction is inverted vs a bank account — a DEBIT is a purchase or charge (money spent on the card); a CREDIT is money ONTO the card, NEVER income. On a credit card statement:\n  - A credit with payment keywords ("PAYMENT RECEIVED", "BBPS", "BILL PAYMENT", "AUTO-PAY"/"AUTOPAY", "PAID", or NEFT/UPI/IMPS/RTGS/ACH/SEPA/WIRE routed to the card) is a bill payment → transactionSubType "debt", category "cc_bill_payment".\n  - "cashback"/"valueback"/"reward cash" credit → transactionSubType "rewards".\n  - A merchant credit for a returned/cancelled/reversed purchase → transactionSubType "refund".\n\n`
      : `Statement context: These transactions are from a Bank statement. A credit is money into the account (salary/deposit/refund/interest); a debit is money out.\n\n`
    : "";

  const txnList = transactions
    .map((t) => {
      const payload: Record<string, string | number> = {
        id: t.id,
        description: t.description,
        amount: t.amount,
        direction: normalizeTransactionType(t.type) ?? "debit",
      };

      if (t.merchant?.trim()) {
        payload.merchant = t.merchant.trim();
      }

      if (t.sourceType) {
        payload.sourceType = t.sourceType;
      }

      return JSON.stringify(payload);
    })
    .join(",\n  ");

  // The persona + category taxonomy + rules live in CATEGORIZATION_SYSTEM_PROMPT, delivered
  // as the system message by aiCategorizer (spec §10). This user prompt carries only the
  // per-call data (statement context + the transaction batch) and the output-format note.
  return `${statementContext}Categorize these transactions:

[
  ${txnList}
]

Return a JSON object keyed by every original transaction ID, with this exact format:
{"original-id": {"classificationStatus": "resolved", "transactionSubType": "<subType>", "category": "category-id", "confidence": <0.0-1.0>}}
For an unresolved purpose, its value must be {"classificationStatus":"unresolved","reason":"brief explanation of missing or ambiguous evidence"}, without guessed classification fields. Keep the reason within 240 characters. Return exactly one value for every requested ID; do not omit rows or invent IDs.

The confidence above is a placeholder — fill in your own score per rule 3. Do NOT copy a fixed value across transactions; it must reflect each transaction's actual evidence.

For resolved objects, select the source/direction's allowed combinations, then the subType and category. self_transfer is for FUND MOVEMENTS (money sent to an account/person) only — a merchant debit purchase is purchase/charge, never self_transfer. If the purpose is unknown, return unresolved with its reason rather than forcing a subtype.

Important: Return ONLY the JSON object, nothing else.`;
}

/**
 * Common category aliases that LLMs might use.
 * Maps LLM-invented category names to the correct IDs.
 */
const CATEGORY_ALIASES: Record<string, string> = {
  // Bills variations
  "bill_payment": "bills",
  "bill-pay": "bills",
  "billpay": "bills",
  "bill_payments": "bills",

  // CC bill payment variations
  "credit_card_payment": "cc_bill_payment",
  "cc_payment": "cc_bill_payment",
  "card_payment": "cc_bill_payment",
  "credit_card_bill": "cc_bill_payment",
  "card_bill_payment": "cc_bill_payment",

  // Loan variations
  "loan_payment": "loans",
  "loan-payment": "loans",
  "emi": "loans",
  "loan_emi": "loans",
  "emi_payment": "loans",
  "loan_repayment": "loans",
  "home_loan_emi": "loans",
  "personal_loan_emi": "loans",
  "car_loan_emi": "loans",

  // Insurance variations
  "insurance_payment": "insurance",
  "insurance_premium": "insurance",
  "premium": "insurance",

  // Income variations
  "salary": "income",
  "wages": "income",
  "payroll": "income",
  "earnings": "income",

  // Interest variations
  "interest_credit": "interest",
  "interest_income": "interest",
  "bank_interest": "interest",

  // Investment variations
  "dividend": "dividends",
  "stocks": "investment",
  "crypto": "investment",
  "trading": "investment",
};

const categoryIds = new Set(DEFAULT_CATEGORIES.map(category => category.id));

// "other" is a real category. Treating unknown text as Other could silently
// confirm a purchase the model never actually classified.
export function normalizeCategoryId(categoryId: string): string | undefined {
  const normalized = categoryId.toLowerCase().trim().replace(/\s+/g, "_");
  if (categoryIds.has(normalized)) return normalized;
  return Object.prototype.hasOwnProperty.call(CATEGORY_ALIASES, normalized)
    ? CATEGORY_ALIASES[normalized] : undefined;
}
