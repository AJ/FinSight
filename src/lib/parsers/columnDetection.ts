/**
 * Shared column detection logic for structured statement parsers (CSV, XLS).
 * Assigns each header one role before choosing the transaction amount layout.
 */

import type { TransactionType } from '@/types';
import { TransactionType as TT, SourceType } from '@/types';
import type { ParsingError } from './contracts';

export type AmountResult =
  | { ok: true; amount: number; type: TransactionType }
  | { ok: false; error: ParsingError };

export function resolveAmount(params: {
  debit: number | null;
  credit: number | null;
  amount: number | null;
  typeValue: string;
  mapping: ColumnMapping;
  rowIndex: number;
  rawRow: Record<string, unknown>;
  sourceType?: SourceType;
}): AmountResult {
  const { mapping, rowIndex, rawRow } = params;

  if (mapping.debitCol && mapping.creditCol) {
    // A single transaction cannot be assigned a direction from two nonzero
    // directional cells. Never discard one side or infer their net movement.
    if (params.debit !== null && params.debit !== 0 && params.credit !== null && params.credit !== 0) {
      return {
        ok: false,
        error: {
          rowIndex,
          rawRow,
          errorMessage: `Row ${rowIndex}: both "${mapping.debitCol}" and "${mapping.creditCol}" contain nonzero amounts. FinSight cannot determine whether this is a debit or a credit.`,
        },
      };
    }
    if (params.debit !== null && params.debit !== 0) {
      return { ok: true, amount: Math.abs(params.debit), type: TT.Debit };
    }
    if (params.credit !== null && params.credit !== 0) {
      return { ok: true, amount: Math.abs(params.credit), type: TT.Credit };
    }
    return {
      ok: false,
      error: {
        rowIndex,
        rawRow,
        errorMessage: `Row ${rowIndex}: Neither "${mapping.debitCol}" nor "${mapping.creditCol}" contains a transaction amount.`,
      },
    };
  }

  if (mapping.debitCol) {
    if (params.debit === null || params.debit === 0) {
      return {
        ok: false,
        error: {
          rowIndex,
          rawRow,
          errorMessage: `Row ${rowIndex}: The "${mapping.debitCol}" column is missing a transaction amount.`,
        },
      };
    }
    return { ok: true, amount: Math.abs(params.debit), type: TT.Debit };
  }

  if (mapping.creditCol) {
    if (params.credit === null || params.credit === 0) {
      return {
        ok: false,
        error: {
          rowIndex,
          rawRow,
          errorMessage: `Row ${rowIndex}: The "${mapping.creditCol}" column is missing a transaction amount.`,
        },
      };
    }
    return { ok: true, amount: Math.abs(params.credit), type: TT.Credit };
  }

  if (mapping.amountCol) {
    if (params.amount === null || params.amount === 0) {
      return {
        ok: false,
        error: { rowIndex, rawRow,
          errorMessage: `Row ${rowIndex}: The "${mapping.amountCol}" column is missing a transaction amount.` },
      };
    }

    // A payment instrument can appear in the Type cell as well as in the heading.
    const value = normalizeHeader(params.typeValue).replace(/\b(?:credit|debit) card\b/g, '').trim();
    const indicator = mapping.typeCol && matchesAny(mapping.typeCol, ['dr', 'cr', 'debit', 'credit', 'd/c', 'c/d']);
    const debit = matchesAny(value, ['debit', 'dr', 'withdrawal', 'expense']) || value === 'purchase' || (indicator && value === 'd');
    const credit = matchesAny(value, ['credit', 'cr', 'deposit', 'income']) || value === 'refund' || (indicator && value === 'c');
    if (debit && credit) {
      return { ok: false, error: { rowIndex, rawRow,
        errorMessage: `Row ${rowIndex}: direction is ambiguous; "${params.typeValue}" contains both debit and credit markers` } };
    }
    if (debit) return { ok: true, amount: Math.abs(params.amount), type: TT.Debit };
    if (credit) return { ok: true, amount: Math.abs(params.amount), type: TT.Credit };

    if (indicator && params.typeValue.trim()) {
      return { ok: false, error: { rowIndex, rawRow,
        errorMessage: `Unrecognized ${mapping.typeCol} value "${params.typeValue}". Specify debit or credit.` } };
    }

    // Sign inference applies only without dedicated Debit/Credit amount columns.
    // Bank signs describe receipts/payments; card signs describe charges/credits.
    const positiveType = params.sourceType === SourceType.CreditCard ? TT.Debit : TT.Credit;
    const type = params.amount >= 0 ? positiveType : positiveType === TT.Credit ? TT.Debit : TT.Credit;
    return { ok: true, amount: Math.abs(params.amount), type };
  }

  return {
    ok: false,
    error: {
      rowIndex,
      rawRow,
      errorMessage: `Row ${rowIndex}: no amount columns available`,
    },
  };
}

export interface ColumnMapping {
  dateCol: string | null;
  descriptionCols: string[];
  amountCol: string | null;
  debitCol: string | null;
  creditCol: string | null;
  typeCol: string | null;
  balanceCol: string | null;
  otherAmounts?: string[];
  currencyCols?: string[];
}

const DATE_KEYWORDS = [
  "date",
  "txn date",
  "transaction date",
  "trans date",
  "value date",
  "posting date",
  "book date",
  "datum",
  "fecha",
  "tarikh",
  "tanggal",
];

const DESC_KEYWORDS = [
  "description",
  "narration",
  "particulars",
  "details",
  "memo",
  "reference",
  "remark",
  "transaction details",
  "merchant",
  "payee",
  "beneficiary",
  "name",
  "keterangan",
];

const AMOUNT_KEYWORDS = ["amount", "transaction amount", "txn amount"];

const DEBIT_KEYWORDS = [
  "debit",
  "withdrawal",
  "dr",
  "debit amount",
  "withdrawal amount",
  "debit(dr)",
  "money out",
  "spent",
  "expense",
];

const CREDIT_KEYWORDS = [
  "credit",
  "deposit",
  "cr",
  "credit amount",
  "deposit amount",
  "credit(cr)",
  "money in",
  "received",
];

const TYPE_KEYWORDS = ["type", "transaction type", "txn type", "cr/dr", "dr/cr"];

const BALANCE_KEYWORDS = [
  "balance",
  "closing balance",
  "running balance",
  "available balance",
];

function normalizeHeader(h: string): string {
  return h
    .toLowerCase()
    // Preserve token boundaries: Amount(Dr) and Amount-Dr must not become amountdr.
    .replace(/[^a-z0-9\s/]/g, " ")
    .replace(/\s+/g, ' ')
    .trim();
}

function matchesAny(header: string, keywords: string[]): boolean {
  const norm = normalizeHeader(header);
  return keywords.some((kw) => norm === kw || new RegExp('\\b' + kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b').test(norm));
}

type ColumnRole = Exclude<keyof ColumnMapping, 'descriptionCols' | 'otherAmounts' | 'currencyCols'>
  | 'description' | 'metadata' | 'billed' | 'currency' | 'billedCurrency' | 'runningBalance' | 'original';

function headerRole(header: string): ColumnRole | null {
  // A qualifier such as Credit Date or Balance Amount does not identify a movement.
  if (matchesAny(header, DATE_KEYWORDS)) return 'dateCol';
  if (matchesAny(header, ['running balance'])) return 'runningBalance';
  if (matchesAny(header, BALANCE_KEYWORDS)) return 'balanceCol';
  const original = matchesAny(header, ['foreign', 'original', 'forex', 'fx']);
  const billed = matchesAny(header, ['billed', 'billing', 'settlement']);
  if (matchesAny(header, ['currency', 'ccy', 'curr']) && !matchesAny(header, AMOUNT_KEYWORDS)) {
    if (original) return 'metadata';
    return billed ? 'billedCurrency' : 'currency';
  }
  if (matchesAny(header, ['limit', 'available credit', 'credit available', 'credit score', 'reward points', 'credit facility', 'credit line'])) return 'metadata';
  if (original && matchesAny(header, ['amount', 'price', 'value', 'debit', 'credit'])) return 'original';
  if (matchesAny(header, DESC_KEYWORDS)) return 'description';

  // "Credit Card"/"Debit Card" describe the source, not the cash direction.
  const monetaryHeader = normalizeHeader(header).replace(/\b(?:credit|debit)\s+card\b/g, 'card');
  const debit = matchesAny(monetaryHeader, DEBIT_KEYWORDS);
  const credit = matchesAny(monetaryHeader, CREDIT_KEYWORDS);
  const amount = matchesAny(monetaryHeader, AMOUNT_KEYWORDS);
  // Combined direction headings contain text (DR or CR), not two numeric amounts.
  if (amount && debit && credit) throw new Error(`Ambiguous amount header "${header}". Separate the amount and Dr/Cr columns.`);
  if (matchesAny(monetaryHeader, [...TYPE_KEYWORDS, 'd/c', 'c/d']) || (debit && credit && !amount)) return 'typeCol';
  if (debit) return 'debitCol';
  if (credit) return 'creditCol';
  if (billed && (amount || /^billed(?: [a-z]{3})?$/.test(monetaryHeader))) return 'billed';
  return amount ? 'amountCol' : null;
}

export function detectColumns(headers: string[]): ColumnMapping {
  const columns = headers.map(header => ({ header, role: headerRole(header) }));
  const candidates = (role: ColumnRole) => columns.filter(column => column.role === role).map(column => column.header);
  const unique = (role: 'debitCol' | 'creditCol' | 'amountCol' | 'typeCol'): string | null => {
    const matches = candidates(role);
    if (matches.length > 1) {
      throw new Error(`Ambiguous ${role.replace('Col', '')} columns: ${matches.map(header => `"${header}"`).join(', ')}. Keep one column for each transaction amount or direction role.`);
    }
    return matches[0] ?? null;
  };
  const debitCol = unique('debitCol');
  const creditCol = unique('creditCol');
  const descriptionCols = candidates('description');
  const billed = candidates('billed');
  const generic = candidates('amountCol');
  const original = candidates('original');
  const directional = debitCol || creditCol;
  if (billed.length > 1 || (!directional && !billed.length && original.length)) {
    const labels = [...billed, ...generic, ...original].join(', ');
    throw new Error(`Ambiguous amount columns: ${labels}. Identify one Billed Amount separately from the original price.`);
  }
  const amountCol = directional ? null : billed[0] ?? unique('amountCol');
  const otherAmounts = directional ? [...generic, ...billed] : [];
  const currencyCols = candidates('billedCurrency').length ? candidates('billedCurrency') : candidates('currency');
  const fallbackDescription = columns.find(column => column.role === null)?.header;

  return {
    dateCol: candidates('dateCol')[0] ?? null,
    descriptionCols: descriptionCols.length ? descriptionCols : fallbackDescription ? [fallbackDescription] : [],
    // Dedicated directional cells are authoritative, even beside generic amounts.
    amountCol,
    ...(otherAmounts.length && { otherAmounts }),
    ...(currencyCols.length && { currencyCols }),
    debitCol,
    creditCol,
    typeCol: unique('typeCol'),
    balanceCol: candidates('runningBalance')[0] ?? candidates('balanceCol')[0] ?? null,
  };
}
