import type { BrowserContext } from '@playwright/test';
import type { TransactionJSON } from '@/models/Transaction';
import { TransactionType } from '@/models/TransactionType';
import { SourceType } from '@/models/SourceType';
import type { CreditCardStatement } from '@/types/creditCard';
import type { ReviewSessionPayload } from '@/lib/pipelines/types';

export const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
export function bankRow(overrides: Partial<TransactionJSON> = {}): TransactionJSON {
  return { id: 'bank-purchase', date: '2025-11-10T00:00:00.000Z', description: 'Market purchase',
    amount: 2000, type: TransactionType.Debit, transactionSubType: 'purchase', category: 'groceries',
    sourceType: SourceType.Bank, localCurrency: INR, merchant: 'Market', isInternational: false,
    reviewReasons: [], categoryConfidence: 1, verificationConfidence: 1, ...overrides };
}
export function cardRow(overrides: Partial<TransactionJSON> = {}): TransactionJSON {
  return bankRow({ id: 'card-purchase', sourceType: SourceType.CreditCard, statementId: 'cc-1',
    cardIssuer: 'HDFC', cardLastFour: '1234', ...overrides });
}
export const cardStatement: CreditCardStatement = {
  id: 'cc-1', fileName: 'test-card.pdf', parseDate: new Date('2025-11-30T00:00:00Z'),
  cardIssuer: 'HDFC', cardLastFour: '1234', cardHolder: 'TEST HOLDER',
  statementDate: new Date('2025-11-30T00:00:00Z'),
  statementPeriod: { start: new Date('2025-11-01T00:00:00Z'), end: new Date('2025-11-30T00:00:00Z') },
  paymentDueDate: new Date('2025-12-20T00:00:00Z'), totalDue: 10000, minimumDue: 500,
  creditLimit: 100000, availableCredit: 90000, previousBalance: 8000,
  paymentsReceived: 0, purchasesAndCharges: 2000, isPaid: false, apr: 0.36,
};

/** Seed once per isolated browser context; navigation/reload must exercise saved state. */
export async function seedLedger(context: BrowserContext, transactions: TransactionJSON[], statements: CreditCardStatement[] = []) {
  await context.addInitScript(({ transactions, statements }) => {
    if (localStorage.getItem('ui-fixture-seeded')) return;
    localStorage.setItem('transaction-storage', JSON.stringify({ state: { transactions, bankSummaries: [] }, version: 4 }));
    localStorage.setItem('credit-card-storage', JSON.stringify({ state: { statements }, version: 0 }));
    localStorage.setItem('ui-fixture-seeded', 'true');
  }, { transactions, statements });
}

export async function seedReview(context: BrowserContext, transactions: TransactionJSON[], incomplete = false,
  extra: Partial<Pick<ReviewSessionPayload, 'format' | 'fileName' | 'currency' | 'statementSummary' | 'verificationReport' | 'statementType' | 'sourceMetadata' | 'warnings'>> = {}) {
  await context.addInitScript(({ transactions, incomplete, currency, extra }) => {
    if (sessionStorage.getItem('ui-review-seeded')) return;
    sessionStorage.setItem('review-session-v1', JSON.stringify({ transactions, currency, format: 'csv',
      statementType: 'bank', fileName: 'test-bank.csv', parseDate: '2025-12-15T00:00:00.000Z', warnings: [],
      ...(incomplete ? { sourceMetadata: { failedChunks: ['Chunk 1/2 (lines 1-20)'] } } : {}), ...extra }));
    sessionStorage.setItem('ui-review-seeded', 'true');
  }, { transactions, incomplete, currency: INR, extra });
}
