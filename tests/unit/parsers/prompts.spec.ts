import { describe, it, expect } from 'vitest';
import { buildTransactionsPrompt } from '@/lib/parsers/extractTransactions';
import { formatCreditCardTransactionInput } from '@/lib/parsers/lineNumbering';
import { EXTRACTION_SYSTEM_PROMPT } from '@/lib/llm/prompts';
import {
  TYPE_DETECTION_PROMPT,
  CC_SUMMARY_PROMPT,
  CC_TRANSACTIONS_PROMPT,
  CC_REWARDS_PROMPT,
  BANK_SUMMARY_PROMPT,
  BANK_TRANSACTIONS_PROMPT,
  TYPE_DETECTION_SCHEMA,
  CC_SUMMARY_SCHEMA,
  CC_TRANSACTIONS_SCHEMA,
  BANK_TRANSACTIONS_SCHEMA,
  CC_REWARDS_SCHEMA,
  BANK_SUMMARY_SCHEMA,
} from '@/lib/parsers/prompts';

describe('prompt templates', () => {
  it('preserves fractional values and genuine integers in the common numeric instructions', () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toContain('0.90 becomes 0.9 (never 90)');
    expect(EXTRACTION_SYSTEM_PROMPT).toContain('117.30 becomes 117.3 (never 11730)');
    expect(EXTRACTION_SYSTEM_PROMPT).toContain('an integer 90 remains 90 (never 0.9)');
    expect(EXTRACTION_SYSTEM_PROMPT).toContain('1.234,56 becomes 1234.56');
    expect(EXTRACTION_SYSTEM_PROMPT).toContain('123,45 becomes 123.45');
    expect(EXTRACTION_SYSTEM_PROMPT).toContain('do not round, rescale or remove fractional digits');
    expect(EXTRACTION_SYSTEM_PROMPT).toContain("follow the stage's missing/unclear-value reporting instructions");
  });

  it.each([CC_SUMMARY_PROMPT, BANK_SUMMARY_PROMPT, CC_TRANSACTIONS_PROMPT, BANK_TRANSACTIONS_PROMPT])(
    'keeps each amount-extraction stage consistent with the common precision rule', prompt => {
      expect(prompt).toContain("system's numeric-precision instructions");
      expect(prompt).toContain('decimal comma');
      expect(prompt).not.toMatch(/remove\s+(?:all\s+)?commas/i);
    });
  it.each(['bank', 'credit_card'] as const)('%s transaction eligibility does not require a named merchant', (source) => {
    const prompt = buildTransactionsPrompt('1||2025-09-03||SERVICE CHARGE||25.00', source);
    const definition = prompt.split(/RULE \d+ — WHAT IS A TRANSACTION/)[1]?.split('DO NOT EXTRACT:')[0];
    expect(definition).toBeDefined();
    expect(definition).toContain('A specific DATE');
    expect(definition).toContain('A transaction DESCRIPTION or NARRATION identifying the activity');
    expect(definition).toContain('A specific AMOUNT');
    expect(definition).toContain('A named merchant or payee is NOT required');
    expect(definition).toContain('return merchant as null rather than inventing a name');
    expect(prompt).not.toMatch(/A MERCHANT NAME or (specific payee|description)/);
    expect(prompt).toContain('Header text, column headers, section titles');
    expect(prompt).toContain('Legal disclaimers, terms & conditions');
    if (source === 'credit_card') {
      expect(prompt).toContain('Summary sections (reward points, cashback summaries)');
      expect(definition).toContain('not a date range, not a due date');
    } else {
      expect(prompt).toContain('Opening/closing balance rows are NOT transactions');
    }
  });

  it.each(['bank', 'credit_card'] as const)('%s requires a merchant key with a supported name or null without replacing the description', (source) => {
    const prompt = buildTransactionsPrompt('1||Cafe Example REF:123456||100', source);
    expect(prompt).toContain('Include the merchant key in every returned transaction');
    expect(prompt).toContain('"merchant": "supported merchant name" | null');
    expect(prompt).toContain('return merchant as null');
    expect(prompt).not.toContain('MERCHANT IDENTIFICATION (OPTIONAL)');
    expect(prompt).not.toContain('omit merchant or return null');
    expect(prompt).not.toMatch(/"merchant":.*\(optional\)/);
    expect(prompt).toContain('Preserve the complete transaction description');
    expect(prompt).toContain('Do not invent a merchant');
    expect(prompt).toContain('never skip a transaction because merchant is unknown');
    const schema = source === 'bank' ? BANK_TRANSACTIONS_SCHEMA : CC_TRANSACTIONS_SCHEMA;
    expect(schema.properties?.transactions?.items?.properties?.merchant?.type).toEqual(['string', 'null']);
    // Prompt-only requirement: local validation/schema enforcement is unchanged.
    expect(schema.properties?.transactions?.items?.required).not.toContain('merchant');
  });
  it('builds a request that preserves empty columns and requires the local header', () => {
    const input = formatCreditCardTransactionInput('DATE & TIME||||TRANSACTION DESCRIPTION||REWARDS||||||||AMOUNT||PI\n'
      + '12/09/2025 21:04||EMI||SwiggyBengaluru||||C||||||14,897.00||l');
    const prompt = buildTransactionsPrompt(input, 'credit_card');
    expect(prompt).toContain(input);
    expect(prompt).toContain('most recent preceding table header');
    expect(prompt).toContain('Empty cells and unnamed header cells retain their numbers');
    expect(prompt).toContain('do not include the [N] label or JSON quotation marks');
    expect(prompt).not.toContain('identify the column headers from the first row');
    // This checks request construction, not a live model's adherence to the rule.
  });
  it.each(['bank', 'credit_card'] as const)('%s distinguishes the complete description from separate financial cells', (source) => {
    const input = source === 'credit_card'
      ? formatCreditCardTransactionInput('DATE||DESCRIPTION||FOREIGN AMOUNT||REWARDS||AMOUNT\n'
        + '06/09/2025||Example Merchant REF:123||$22.80||+ 65||2035.93')
      : '1||DATE||NARRATION||DEBIT||CREDIT||BALANCE\n'
        + '2||06/09/2025||Example Merchant REF:123||2035.93||||5000.00';
    const prompt = buildTransactionsPrompt(input, source);
    expect(prompt).toContain(input);
    expect(prompt).toContain('description/narration cell, not the complete transaction row');
    expect(prompt).toContain('Include its references and wrapped continuation text');
    expect(prompt).toContain('Do not append values from separate cells to description');
    expect(prompt).toContain('foreign amounts, reward points, billed amounts or eligibility labels');
    expect(prompt).toContain('Retain numbers and other text genuinely present within the description/narration cell');
    // Request-contract assertion only: real-model adherence requires an actual import.
  });
  const prompts = [
    TYPE_DETECTION_PROMPT,
    CC_SUMMARY_PROMPT,
    CC_TRANSACTIONS_PROMPT,
    CC_REWARDS_PROMPT,
    BANK_SUMMARY_PROMPT,
    BANK_TRANSACTIONS_PROMPT,
  ];

  it('all prompts are non-empty strings', () => {
    for (const prompt of prompts) {
      expect(typeof prompt).toBe('string');
      expect(prompt.length).toBeGreaterThan(100);
      // Prompts should contain JSON structure guidance for the LLM
      expect(prompt.toLowerCase()).toMatch(/json|response|output/);
    }
  });

  it('all prompts contain RAW_TEXT placeholder', () => {
    for (const prompt of prompts) {
      expect(prompt.split('{RAW_TEXT}')).toHaveLength(2);
    }
  });

  it('CC transaction prompt does NOT carry subtype guidance — extraction emits type only (D1)', () => {
    // D1: transactionSubType is decided by the classification pass, not extraction.
    expect(CC_TRANSACTIONS_PROMPT).not.toContain('transactionSubType');
  });

  it('CC transaction prompt requires reasoning for classification transparency', () => {
    expect(CC_TRANSACTIONS_PROMPT).toContain('reasoning');
    expect(CC_TRANSACTIONS_PROMPT).toMatch(/RULE \d+ — REASONING/);
  });

  it.each(['bank', 'credit_card'] as const)('%s inserts statement text literally once', source => {
    const input = "1||2025-11-10||Example $& $$ $` $' {RAW_TEXT}||25.00";
    expect(buildTransactionsPrompt(input, source).split(input)).toHaveLength(2);
  });
});

describe('parser structured-output schemas', () => {
  it('TYPE_DETECTION_SCHEMA has type enum and required core fields', () => {
    expect(TYPE_DETECTION_SCHEMA.type).toBe('object');
    expect(TYPE_DETECTION_SCHEMA.properties?.type?.enum).toEqual(['bank', 'credit_card', 'unknown']);
    expect(TYPE_DETECTION_SCHEMA.required).toEqual(['type', 'confidence']);
    expect(TYPE_DETECTION_SCHEMA.additionalProperties).toBe(true);
  });

  it('CC_TRANSACTIONS_SCHEMA enforces the transaction type enum only (D1: no subtype at extraction)', () => {
    const txn = CC_TRANSACTIONS_SCHEMA.properties?.transactions?.items;
    expect(txn?.properties?.type?.enum).toEqual(['debit', 'credit']);
    // D1: transactionSubType is a classification-pass output, not an extraction field.
    expect(txn?.properties?.transactionSubType).toBeUndefined();
    expect(txn?.required).toEqual(['date', 'description', 'amount', 'type']);
    expect(CC_TRANSACTIONS_SCHEMA.required).toEqual(['transactions']);
  });

  it('BANK_TRANSACTIONS_SCHEMA carries balance and same required core', () => {
    const txn = BANK_TRANSACTIONS_SCHEMA.properties?.transactions?.items;
    expect(txn?.properties?.balance?.type).toEqual(['number', 'null']);
    expect(txn?.required).toEqual(['date', 'description', 'amount', 'type']);
  });

  it('BANK_SUMMARY_SCHEMA includes the explicitly attached closing date as a required nullable field', () => {
    expect(BANK_SUMMARY_SCHEMA.required).toEqual([
      'statementDate', 'statementPeriodStart', 'statementPeriodEnd', 'accountNumber',
      'accountHolderName', 'bankName', 'accountType', 'openingBalance', 'closingBalance', 'closingBalanceDate',
    ]);
    for (const f of ['openingBalance', 'closingBalance']) {
      expect(BANK_SUMMARY_SCHEMA.properties?.[f]?.type).toEqual(['number', 'null']);
    }
    expect(BANK_SUMMARY_SCHEMA.properties?.closingBalanceDate?.type).toEqual(['string', 'null']);
  });

  it('CC_SUMMARY + CC_REWARDS are permissive objects', () => {
    expect(CC_SUMMARY_SCHEMA.required).toEqual(['previousBalanceCandidates']);
    expect(CC_SUMMARY_SCHEMA.additionalProperties).toBe(true);
    expect(CC_REWARDS_SCHEMA.additionalProperties).toBe(true);
  });
});

describe('extraction prompt trimming (D1: subtype moved to classification)', () => {
  it('subtype list is NOT in the extraction prompts — classification owns it', () => {
    expect(CC_TRANSACTIONS_PROMPT).not.toContain('Sub Types must be one of');
    expect(BANK_TRANSACTIONS_PROMPT).not.toContain('Sub Types must be one of');
  });

  it('type detection prompt carries the JSON skeleton (restored)', () => {
    expect(TYPE_DETECTION_PROMPT).toContain('Return ONLY a JSON object');
  });
});
