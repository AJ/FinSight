import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as XLSX from 'xlsx';
import ActualCreditCardsPage from '@/app/credit-cards/page';
import { AppTestContext } from '../AppTestContext';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { useMerchantRuleStore } from '@/lib/store/merchantRuleStore';
import { reviewSessionRepository } from '@/lib/review/reviewSessionRepository';
import { finalizeReviewImport } from '@/lib/pipelines/postReviewPipeline';
import { parseCSV } from '@/lib/parsers/csvParser';
import { parseXLS } from '@/lib/parsers/xlsParser';
import { makeCategory, makeCsvFile, makeTransaction } from '@tests/unit/factories';
import { CategorizedBy, SourceType } from '@/types';
import type { CreditCardStatement } from '@/types/creditCard';

vi.mock('react-chartjs-2', () => ({ Bar: () => <canvas />, Line: () => <canvas />, Pie: () => <canvas /> }));
function CreditCardsPage() { return <AppTestContext><ActualCreditCardsPage /></AppTestContext>; }
const INR = { code: 'INR', symbol: '₹', name: 'Indian Rupee' };
const row = (amount = 100, subtype = 'purchase', type: 'debit' | 'credit' = 'debit', date = '2025-11-15') =>
  makeTransaction({ amount, transactionSubType: subtype, type, sourceType: SourceType.CreditCard,
    date, category: makeCategory(subtype === 'rewards' ? 'cashback' : subtype === 'debt' ? 'cc_bill_payment' : 'groceries') });
const statement: CreditCardStatement = {
  id: 'statement', fileName: 'card.pdf', parseDate: new Date('2025-12-02'),
  statementDate: new Date('2025-12-02'), cardIssuer: 'Example', cardLastFour: '1234',
  statementPeriod: { start: new Date('2025-11-01'), end: new Date('2025-11-30') },
  paymentDueDate: new Date('2025-12-22'), totalDue: 200, minimumDue: 10, creditLimit: 1000,
  availableCredit: 800, previousBalance: 0, paymentsReceived: 0, purchasesAndCharges: 200, isPaid: false,
};
beforeEach(() => {
  useTransactionStore.setState({ transactions: [], bankSummaries: [], selectedIds: [] });
  useCreditCardStore.setState({ statements: [] });
  useMerchantRuleStore.setState({ rules: [] });
  useSettingsStore.setState({ currency: INR });
});
afterEach(() => {
  cleanup();
  reviewSessionRepository.clear();
  useTransactionStore.setState({ transactions: [], bankSummaries: [] });
  useCreditCardStore.setState({ statements: [] });
});

it.each(['csv', 'xlsx'] as const)('keeps real %s card parsing, confirmed save and restored spending accessible without a summary', async format => {
  const inputRows = [
    { Date: '15/11/2025', Description: 'Groceries', Debit: '100', Credit: '' },
    { Date: '16/11/2025', Description: 'Refund', Debit: '', Credit: '20' },
    { Date: '17/11/2025', Description: 'Cashback', Debit: '', Credit: '5' },
    { Date: '18/11/2025', Description: 'Card payment', Debit: '', Credit: '200' },
  ];
  let bundle;
  if (format === 'csv') {
    bundle = await parseCSV(makeCsvFile('Date,Description,Debit,Credit\n' + inputRows.map(r =>
      [r.Date, r.Description, r.Debit, r.Credit].join(',')).join('\n')), { statementType: 'credit_card', defaultCurrency: INR });
  } else {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(inputRows), 'Transactions');
    const bytes = XLSX.write(book, { type: 'array', bookType: 'xlsx' });
    bundle = await parseXLS({ name: 'card.xlsx', arrayBuffer: async () => bytes } as File,
      { statementType: 'credit_card', defaultCurrency: INR });
  }
  expect(bundle.statementSummary).toBeNull();
  expect(bundle.transactions).toHaveLength(4);
  expect(bundle.transactions.every(t => t.sourceType === SourceType.CreditCard)).toBe(true);
  // Simulate valid user-confirmed classifications; no model or keyword classification is invoked.
  const subtypes = ['purchase', 'refund', 'rewards', 'debt'] as const;
  const reviewed = bundle.transactions.map((t, index) => t.cloneWith({
    transactionSubType: subtypes[index], category: index === 2 ? 'cashback' : index === 3 ? 'cc_bill_payment' : 'groceries',
    categorizedBy: CategorizedBy.Manual, reviewReasons: [],
  }));
  reviewSessionRepository.save({ transactions: reviewed, currency: INR, format, statementType: 'credit_card',
    fileName: `card.${format}`, parseDate: new Date(), statementSummary: null, warnings: [] });
  await finalizeReviewImport(reviewed, { addTransactions: useTransactionStore.getState().addTransactions,
    addCreditCardStatement: useCreditCardStore.getState().addStatement });
  await useTransactionStore.persist.rehydrate();
  expect(useCreditCardStore.getState().statements).toHaveLength(0);
  const before = useTransactionStore.getState().transactions.map(t => t.toJSON());
  const view = render(<CreditCardsPage />);
  expect(screen.getByRole('tab', { name: 'Cards' }).getAttribute('data-state')).toBe('active');
  expect(screen.getByRole('tablist').className).toContain('group-data-[orientation=horizontal]/tabs:h-auto');
  expect(screen.queryByText('No Credit Card Data')).toBeNull();
  expect(screen.getByText('4 imported card transactions')).toBeTruthy();
  const card = screen.getByRole('region', { name: 'Spending by card' });
  expect(within(screen.getByText('Net card spending').parentElement!).getByText('₹75')).toBeTruthy(); // 100 − 20 − 5; payment 200 is not spending.
  expect(within(card).getByText('Unknown card')).toBeTruthy();
  expect(screen.queryByText('Total Outstanding')).toBeNull();
  expect(screen.queryByRole('region', { name: 'Your cards list' })).toBeNull();
  const user = userEvent.setup();
  await user.click(screen.getByRole('tab', { name: 'Spending' }));
  expect(screen.getByLabelText('Analysis reconciliation').textContent).toContain('Net card spending₹75');
  expect(useTransactionStore.getState().transactions.map(t => t.toJSON())).toEqual(before);
  view.unmount();
  await useTransactionStore.persist.rehydrate();
  render(<CreditCardsPage />);
  expect(within(screen.getByText('Net card spending').parentElement!).getByText('₹75')).toBeTruthy();
});

it('opens the existing import dialog from the single missing-summary notice', async () => {
  useTransactionStore.setState({ transactions: [row()] });
  render(<CreditCardsPage />);
  expect(screen.getAllByRole('region', { name: 'Missing statement details' })).toHaveLength(1);
  await userEvent.setup().click(screen.getByRole('button', { name: 'Import statement' }));
  expect(screen.getByLabelText('Upload requested').textContent).toBe('true');
});

it.each([
  ['Statements & Charges', 'statement history', 'Statement History'],
  ['Repayment Strategy', 'repayment planning', 'Repayment Planner'],
  ['Rewards', 'statement-reported rewards', 'Reward Points'],
])('explains missing facts in %s without mounting statement-dependent panels', async (tab, description, panel) => {
  useTransactionStore.setState({ transactions: [row()] });
  render(<CreditCardsPage />);
  await userEvent.setup().click(screen.getByRole('tab', { name: tab }));
  expect(screen.getByText(`Statement details are required to show ${description}.`)).toBeTruthy();
  expect(screen.queryByText(panel, { exact: true, selector: '[data-slot="card-title"]' })).toBeNull();
  expect(screen.queryByText('Health Score', { exact: true })).toBeNull();
  expect(screen.getAllByRole('button', { name: 'Import statement' })).toHaveLength(1);
});

it('keeps transaction insights accessible without a statement-dependent debt warning', async () => {
  useTransactionStore.setState({ transactions: [row()] });
  render(<CreditCardsPage />);
  await userEvent.setup().click(screen.getByRole('tab', { name: 'AI Insights' }));
  expect(screen.getByText('AI Spending Insights', { exact: true })).toBeTruthy();
  expect(screen.queryByText('Debt Health', { exact: true })).toBeNull();
});

it('retains the normal statement-backed KPI and two-card layout and restores it reactively', async () => {
  useTransactionStore.setState({ transactions: [row()] });
  render(<CreditCardsPage />);
  expect(screen.queryByRole('region', { name: 'Your cards list' })).toBeNull();
  act(() => useCreditCardStore.setState({ statements: [statement] }));
  expect(screen.queryByRole('region', { name: 'Missing statement details' })).toBeNull();
  expect(screen.getByText('1 card tracked • 1 transactions')).toBeTruthy();
  expect(screen.getByText('Total Outstanding')).toBeTruthy();
  expect(screen.getByText('Next Payment Due')).toBeTruthy();
  expect(screen.getByText('Health Score')).toBeTruthy();
  expect(screen.getByRole('region', { name: 'Your cards list' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Show details for Example 1234' })).toBeTruthy();
  expect(screen.getByRole('region', { name: 'Spending by card' }).parentElement?.parentElement?.className).toContain('lg:grid-cols-2');
  await userEvent.setup().click(screen.getByRole('tab', { name: 'Repayment Strategy' }));
  expect(screen.getByText('Repayment Planner', { exact: true })).toBeTruthy();
  expect(screen.queryByText('Interest Calculator', { exact: true })).toBeNull();
  expect(screen.queryByText('Payment Strategy', { exact: true, selector: '[data-slot="card-title"]' })).toBeNull();
  expect(screen.queryByText('Statement History', { exact: true })).toBeNull();
  expect(screen.queryByText('Card Fees & Charges', { exact: true })).toBeNull();
  expect(screen.queryByRole('tab', { name: /^Payment Behavior$/ })).toBeNull();
  await userEvent.setup().click(screen.getByRole('tab', { name: /^Statements & Charges$/ }));
  expect(screen.getByText('Statement History', { exact: true })).toBeTruthy();
  expect(screen.getByText('Card Fees & Charges', { exact: true })).toBeTruthy();
  expect(screen.queryByText('Repayment Planner', { exact: true })).toBeNull();
});

it.each(['empty', 'bank-only'])('preserves the import screen for %s data', kind => {
  if (kind === 'bank-only') useTransactionStore.setState({ transactions: [makeTransaction({ sourceType: SourceType.Bank })] });
  render(<CreditCardsPage />);
  expect(screen.getByText('No Credit Card Data')).toBeTruthy();
  expect(screen.queryByRole('tab', { name: 'Spending' })).toBeNull();
});

it('retains statement facts without manufacturing transaction spending in a summary-only fixture', () => {
  useCreditCardStore.setState({ statements: [statement] });
  render(<CreditCardsPage />);
  expect(screen.getByText('Total Outstanding')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Show details for Example 1234' })).toBeTruthy();
  expect(screen.getByText('No recorded spending')).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Missing statement details' })).toBeNull();
});

it('does not hide the page or source when imported card rows have no spending contribution', () => {
  useTransactionStore.setState({ transactions: [row(200, 'debt', 'credit')] });
  render(<CreditCardsPage />);
  expect(screen.queryByText('No Credit Card Data')).toBeNull();
  expect(screen.getByText('1 imported card transaction')).toBeTruthy();
  expect(screen.getByText('No recorded spending')).toBeTruthy();
  expect(screen.getByRole('tab', { name: 'Spending' })).toBeTruthy();
});

it('updates saved classifications while preserving every row and its card source', () => {
  const purchase = row();
  useTransactionStore.setState({ transactions: [purchase] });
  render(<CreditCardsPage />);
  expect(within(screen.getByText('Net card spending').parentElement!).getByText('₹100')).toBeTruthy();
  act(() => useTransactionStore.setState({ transactions: [purchase.cloneWith({ category: 'dining' })] }));
  expect(within(screen.getByText('Net card spending').parentElement!).getByText('₹100')).toBeTruthy();
  expect(useTransactionStore.getState().transactions).toHaveLength(1);
  expect(useTransactionStore.getState().transactions[0].sourceType).toBe(SourceType.CreditCard);
});

it('keeps transaction-only access and month controls when the chosen calendar month is empty', async () => {
  useTransactionStore.setState({ transactions: [row(100, 'purchase', 'debit', '2025-09-15'), row(200)] });
  render(<CreditCardsPage />);
  const originalScroll = HTMLElement.prototype.scrollIntoView;
  // jsdom has no scrolling layout; Radix calls this while focusing calendar options.
  HTMLElement.prototype.scrollIntoView = vi.fn();
  try {
    const length = screen.getByRole('combobox', { name: 'Period length' });
    fireEvent.keyDown(length, { key: 'ArrowDown' });
    await userEvent.setup().click(await screen.findByRole('option', { name: '1 month' }));
    const month = screen.getByRole('combobox', { name: 'Ending month' });
    fireEvent.keyDown(month, { key: 'ArrowDown' });
    await userEvent.setup().click(await screen.findByRole('option', { name: 'Oct 2025' }));
    expect(screen.getByText('No recorded spending')).toBeTruthy();
    expect(screen.getByText('2 imported card transactions')).toBeTruthy();
    expect(screen.queryByText('No Credit Card Data')).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Ending month' }).textContent).toContain('Oct 2025');
    expect(screen.getByRole('tab', { name: 'Spending' })).toBeTruthy();
    expect(useTransactionStore.getState().transactions).toHaveLength(2);
  } finally {
    HTMLElement.prototype.scrollIntoView = originalScroll;
  }
});
