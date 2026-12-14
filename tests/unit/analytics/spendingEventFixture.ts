import { makeTransaction, makeCategory } from '@tests/unit/factories';

export function spendingEvents() {
  const amounts = [100, 200, 300, 400, 500];
  const rows = amounts.map((amount, i) => makeTransaction({
    id: `purchase-${i}`, amount, date: '2026-03-02', description: 'EVENT MERCHANT',
    transactionSubType: 'purchase', category: makeCategory('groceries'),
  }));
  rows.push(
    makeTransaction({ id: 'refund', amount: 1500, date: '2026-03-03', type: 'credit',
      transactionSubType: 'refund', category: makeCategory('groceries'), description: 'EVENT MERCHANT' }),
    makeTransaction({ id: 'atm', amount: 40, date: '2026-03-02', transactionSubType: 'withdrawal',
      category: makeCategory('cash_withdrawal'), description: 'ATM WITHDRAWAL' }),
    makeTransaction({ id: 'interest-paid', amount: 60, date: '2026-03-02', transactionSubType: 'interest',
      category: makeCategory('interest'), description: 'INTEREST CHARGED' }),
    makeTransaction({ id: 'payment', amount: 9000, date: '2026-03-02', transactionSubType: 'debt',
      category: makeCategory('cc_bill_payment'), description: 'CARD BILL PAYMENT' }),
    makeTransaction({ id: 'transfer', amount: 9000, date: '2026-03-02', transactionSubType: 'self_transfer',
      category: makeCategory('transfer'), description: 'OWN TRANSFER' }),
  );
  return rows;
}
