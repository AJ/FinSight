import type { CreditCardStatement } from '@/types/creditCard';

export function paymentStatement(overrides: Partial<CreditCardStatement> = {}): CreditCardStatement {
  return {
    id: 'statement', fileName: 'synthetic.pdf', parseDate: new Date(2026, 9, 2),
    cardIssuer: 'Example', cardLastFour: '1234',
    statementPeriod: { start: new Date(2026, 8, 3), end: new Date(2026, 9, 1) },
    statementDate: new Date(2026, 9, 2), paymentDueDate: new Date(2026, 9, 22),
    totalDue: 100, minimumDue: 10, creditLimit: 10000, availableCredit: 9900,
    previousBalance: 1000, paymentsReceived: 500, purchasesAndCharges: 100,
    interestCharged: 0, lateFee: 0, isPaid: false,
    ...overrides,
  };
}
