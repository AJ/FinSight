import { describe, it, expect } from 'vitest';
import { buildTransactionsPrompt } from '@/lib/parsers/extractTransactions';
import { identifyStatementDateOrder } from '@/lib/parsers/dateParser';

describe.each(['bank', 'credit_card'] as const)('%s transaction request', type => {
  it('inserts the issuer and source once, in their own positions', () => {
    const prompt = buildTransactionsPrompt('2||River Cafe $& {BANK_CONTEXT}', type, 'Bank {raw_text}');
    expect(prompt).toContain('issued by BANK {RAW_TEXT}');
    expect(prompt.split('2||River Cafe $& {BANK_CONTEXT}')).toHaveLength(2);
    expect(prompt.indexOf('2||River Cafe')).toBeGreaterThan(prompt.indexOf('INPUT'));
  });
  it('gives dotted dates their own supporting example outside the chunk', () => {
    const prompt = buildTransactionsPrompt('04.07.2025 Cafe', type, null, identifyStatementDateOrder('07.15.2025'));
    expect(prompt).toContain('MM.DD.YYYY');
    expect(prompt).toContain('"07.15.2025" means 2025-07-15');
    expect(prompt).not.toContain('Source numeric date order is UNKNOWN');
  });
  it('keeps opposing formats separate and refuses to choose between contradictory dotted dates', () => {
    const build = (source: string) => buildTransactionsPrompt('04.07.2025 Cafe', type, null, identifyStatementDateOrder(source));
    expect(build('07/15/2025 15.07.2025')).toContain('DD.MM.YYYY');
    expect(build('07/15/2025 15.07.2025')).toContain('MM/DD/YYYY');
    expect(build('07.15.2025 15.07.2025')).toContain('CONFLICTING');
  });
});

describe('buildTransactionsPrompt', () => {
  it.each(['bank', 'credit_card'] as const)('adds full-statement evidence to an ambiguous-only %s chunk', type => {
    const chunk = '04/07/2025 Example merchant 117.30';
    const evidence = identifyStatementDateOrder(`${chunk}\n15/07/2025 Other merchant 1.00`);
    const prompt = buildTransactionsPrompt(chunk, type, null, evidence);
    expect(prompt).toContain('STATEMENT-WIDE DATE GUIDANCE');
    expect(prompt).toContain('day/month/year (DD/MM/YYYY)');
    expect(prompt).toContain('"15/07/2025" means 2025-07-15');
    expect(prompt).toContain('even when the supporting source date is outside this chunk');
    expect(prompt).toContain(chunk);
    expect(prompt).not.toContain('Other merchant');
    expect(prompt).toContain('Return date fields as YYYY-MM-DD');
  });
  it('uses MDY evidence rather than defaulting to DMY', () => {
    expect(buildTransactionsPrompt('04/07/2025 Example', 'bank', null,
      identifyStatementDateOrder('07/15/2025'))).toContain('month/day/year (MM/DD/YYYY)');
  });
  it.each(['', '04/07/2025'])('does not present unknown evidence from %s as a determined order', text => {
    const prompt = buildTransactionsPrompt('04/07/2025 Merchant $& {BANK_CONTEXT}', 'bank', null,
      identifyStatementDateOrder(text));
    expect(prompt).toContain('Source numeric date order is UNKNOWN');
    expect(prompt).toContain('retain a valid best-effort interpretation');
    expect(prompt).toContain('sourceDateText');
    expect(prompt).toContain('Do not use issuer country');
    expect(prompt).not.toContain('Numeric source dates establish');
    expect(prompt).toContain('Merchant $& {BANK_CONTEXT}');
  });
  it('supplies opposing examples without selecting a majority order', () => {
    const prompt = buildTransactionsPrompt('04/07/2025 Example', 'credit_card', null,
      identifyStatementDateOrder('15/07/2025\n07/16/2025'));
    expect(prompt).toContain('CONFLICTING order evidence');
    expect(prompt).toContain('"15/07/2025" supports day/month/year');
    expect(prompt).toContain('"07/16/2025" supports month/day/year');
    expect(prompt).toContain('Do not present a majority or default interpretation as proven');
    expect(prompt).not.toContain('Numeric source dates establish');
  });
  it('returns CC transaction prompt', () => {
    const result = buildTransactionsPrompt('raw text', 'credit_card');
    expect(result).toContain('raw text');
    // D1: extraction emits type only. transactionSubType is decided by the classification
    // pass, so the extraction prompt must NOT ask for it.
    expect(result).not.toContain('transactionSubType');
    expect(result.length).toBeGreaterThan(100);
  });

  it('returns bank transaction prompt', () => {
    const result = buildTransactionsPrompt('raw text', 'bank');
    expect(result).toContain('raw text');
    expect(result).toContain('debit');
    expect(result.length).toBeGreaterThan(100);
  });

  it('includes bank name in context', () => {
    const result = buildTransactionsPrompt('raw text', 'bank', 'HDFC');
    expect(result).toContain('HDFC');
  });

  it('inserts source contents literally, without expanding replacement tokens', () => {
    const source = '2||[1] "Merchant $& $\' $` $$ {BANK_CONTEXT}"';
    expect(buildTransactionsPrompt(source, 'credit_card', 'Bank $&')).toContain(source);
    expect(buildTransactionsPrompt(source, 'credit_card', 'Bank $&')).toContain('issued by BANK $&');
  });
});

// ─── Row identity: line-number rules in the transactions prompts ────────────

import {
  CC_TRANSACTIONS_PROMPT,
  BANK_TRANSACTIONS_PROMPT,
  CC_TRANSACTIONS_SCHEMA,
  BANK_TRANSACTIONS_SCHEMA,
} from '@/lib/parsers/prompts';

describe('transactions prompts — line-number rules (row identity)', () => {
  it('bank prompt documents sourceLine, tableHeader, and the line number', () => {
    expect(BANK_TRANSACTIONS_PROMPT).toContain('sourceLine');
    expect(BANK_TRANSACTIONS_PROMPT).toContain('tableHeader');
    expect(BANK_TRANSACTIONS_PROMPT).toContain('line number');
  });

  it('credit card prompt documents sourceLine, tableHeader, and the line number', () => {
    expect(CC_TRANSACTIONS_PROMPT).toContain('sourceLine');
    expect(CC_TRANSACTIONS_PROMPT).toContain('tableHeader');
    expect(CC_TRANSACTIONS_PROMPT).toContain('line number');
  });

  it('bank RULE 5 anchors column counting after the leading line number', () => {
    expect(BANK_TRANSACTIONS_PROMPT).toContain('column counting starts after it');
  });

  it('both transaction schemas expose sourceLine and tableHeader', () => {
    const ccProps = CC_TRANSACTIONS_SCHEMA.properties as Record<string, { items?: { properties?: Record<string, unknown> } }>;
    expect(ccProps.transactions?.items?.properties?.sourceLine).toBeDefined();
    expect(ccProps.tableHeader).toBeDefined();

    const bankProps = BANK_TRANSACTIONS_SCHEMA.properties as Record<string, { items?: { properties?: Record<string, unknown> } }>;
    expect(bankProps.transactions?.items?.properties?.sourceLine).toBeDefined();
    expect(bankProps.tableHeader).toBeDefined();
  });
});
