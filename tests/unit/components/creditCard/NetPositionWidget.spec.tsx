import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { NetPositionWidget } from "@/components/creditCard/NetPositionWidget";
import { useTransactionStore } from "@/lib/store/transactionStore";
import { useSettingsStore } from "@/lib/store/settingsStore";
import { formatCurrency } from "@/lib/currencyFormatter";
import { analyzeNetPosition } from '@/lib/analytics';
import { seed, makeStmt, makeBankSummary } from './balanceFixtures';
import { makeTransaction } from '@tests/unit/factories';
import { SourceType } from '@/types';
const INR = { code: "INR", symbol: "₹", name: "Indian Rupee" };

describe("NetPositionWidget", () => {
  beforeEach(() => {
    localStorage.clear();
    useSettingsStore.setState({ currency: INR, llmProvider: "ollama", llmServerUrl: "", llmModel: null });
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 3, 20, 12) });
  });
  afterEach(() => { vi.useRealTimers(); });

  it('uses only statements available at the current instant and respects historical cutoffs', () => {
    const bank = [makeBankSummary({ closingBalanceDate: '2026-04-19' })];
    const cc = [
      makeStmt({ id: 'past', statementDate: new Date(2026, 3, 20, 6), totalDue: 1000 }),
      makeStmt({ id: 'future', statementDate: new Date(2026, 3, 20, 18), totalDue: 9000 }),
    ];
    seed({ bank, cc });
    render(<NetPositionWidget />);
    expect(screen.getByLabelText('Estimated net position amount').textContent).toBe('₹4,000');
    expect(analyzeNetPosition(bank, cc, new Date(2026, 3, 20)).value).toBe(5000);
  });
  it('07G retains the recorded balance after transaction updates and responds to new summaries', async () => {
    seed({ bank: [makeBankSummary({ closingBalance: 1000 })], cc: [makeStmt({ totalDue: 200 })] });
    const { container } = render(<NetPositionWidget />);
    act(() => useTransactionStore.setState({ transactions: [makeTransaction({ amount: 500, type: 'debit',
      transactionSubType: 'purchase', sourceType: SourceType.Bank, date: '2026-04-15' })] }));
    expect(container.textContent).toContain(formatCurrency(1000, INR));
    expect(container.textContent).toContain(formatCurrency(800, INR));
    expect(container.textContent).not.toContain('31 Mar 2026');
    fireEvent.click(screen.getByRole('button', { name: 'Bank balance details' }));
    expect((await screen.findByRole('tooltip')).textContent).toContain('31 Mar 2026');
    expect(container.textContent).not.toContain('One bank balance used');
    expect(container.textContent).not.toContain('Subsequent card payments');
    expect(container.querySelector('[title]')).toBeNull();
    act(() => useTransactionStore.setState({ bankSummaries: [makeBankSummary({ closingBalance: 900,
      statementPeriodEnd: '2026-04-10' })] }));
    expect(container.textContent).toContain(formatCurrency(900, INR));
    expect(container.textContent).toContain(formatCurrency(700, INR));
    expect((await screen.findByRole('tooltip')).textContent).toContain('10 Apr 2026');
  });
  it('07F identifies a generation-date approximation instead of presenting it as a reported closing date', async () => {
    seed({ bank: [makeBankSummary({ statementDate: '2026-04-01', statementPeriodEnd: null })],
      cc: [makeStmt({ totalDue: 1000 })] });
    const { container } = render(<NetPositionWidget />);
    expect(container.textContent).toContain('1 Apr 2026');
    expect(screen.getByRole('button', { name: 'Bank balance details' })).toBeTruthy();
    expect(container.textContent).not.toContain('Bank balance date is approximate');
    expect(container.textContent).not.toContain('(reported closing-balance date)');
    fireEvent.click(screen.getByRole('button', { name: 'Bank balance details' }));
    expect((await screen.findByRole('tooltip')).textContent).toContain('Approximate balance date: 1 Apr 2026');
  });

  it("bank + contemporaneous card → breakdown with Available = bank − card", () => {
    seed({ bank: [makeBankSummary({ closingBalance: 5000 })], cc: [makeStmt({ totalDue: 1000 })] });
    const { container } = render(<NetPositionWidget />);
    expect(screen.getAllByText("Estimated Net Position")).toHaveLength(1);
    expect(screen.getByRole('group', { name: 'Recorded Bank Balance' })).toBeTruthy();
    expect(screen.getByText("CC Outstanding")).toBeTruthy();

    // 5000 − 1000 = 4000, formatted via the same path the widget uses.
    expect(screen.getByLabelText('Estimated net position amount').textContent).toBe('₹4,000');
    expect(container.textContent).toContain(formatCurrency(5000, INR, false));
    expect(container.textContent).toContain(`-${formatCurrency(1000, INR, false)}`);
  });

  it('net below zero stays prominent without a warning paragraph', () => {
    seed({ bank: [makeBankSummary({ closingBalance: 500 })], cc: [makeStmt({ totalDue: 1000 })] });
    const { container } = render(<NetPositionWidget />);
    expect(container.textContent).toContain(formatCurrency(-500, INR));
    expect(container.textContent).not.toContain('Included card debt exceeds');
  });

  it('older card debt stays included with its identity and date', () => {
    seed({
      bank: [makeBankSummary({ closingBalance: 5000 })],
      cc: [makeStmt({ statementDate: new Date("2026-01-01"), totalDue: 1000 })], // 90d behind the bank
    });
    const { container } = render(<NetPositionWidget />);
    expect(screen.queryByText('stale, excluded')).toBeNull();
    expect(container.textContent).toContain('Visa ****1234');
    expect(container.textContent).toContain('1 Jan 2026');
    expect(container.textContent).not.toContain('retained');
    expect(screen.getByRole('button', { name: 'Visa ****1234 details' })).toBeTruthy();
    expect(container.textContent).toContain(formatCurrency(4000, INR, false));
  });

  it("bank only, no card → shows balance with the no-card warning", () => {
    seed({ bank: [makeBankSummary({ closingBalance: 5000 })], cc: [] });
    const { container } = render(<NetPositionWidget />);
    expect(container.textContent).toContain('No card data');
    expect(container.textContent).toContain(formatCurrency(5000, INR, false));
  });

  it("no bank, card present → no number, shows the no-bank warning", () => {
    seed({ bank: [], cc: [makeStmt({ totalDue: 1000 })] });
    const { container } = render(<NetPositionWidget />);
    expect(container.textContent).toContain("No bank statement — net cash position cannot be calculated.");
    // The title remains, but no numeric breakdown is rendered without a bank balance.
    expect(screen.queryByRole('group', { name: 'Recorded Bank Balance' })).toBeNull();
    expect(container.querySelector('.font-mono')).toBeNull();
  });

  it("no bank and no card → renders nothing", () => {
    seed({ bank: [], cc: [] });
    const { container } = render(<NetPositionWidget />);
    expect(container.firstChild).toBeNull();
  });

  it('paid and unknown cards remain distinct; partial status stays visible', () => {
    seed({ bank: [makeBankSummary({})], cc: [makeStmt({ isPaid: true }),
      makeStmt({ id: 'unknown', cardLastFour: '5678', totalDue: null })] });
    const { container } = render(<NetPositionWidget />);
    expect(container.textContent).toContain('Paid');
    expect(container.textContent).toContain('Unavailable');
    expect(container.textContent).toContain('Partial');
    expect(container.textContent).not.toContain('amount due not available');
    expect(container.querySelector('[title]')).toBeNull();
  });

  it('pairs the account identity with its balance and keeps date/details off the visible row', async () => {
    const name = 'KOTAK MAHINDRA BANK WITH A LONG DISPLAY NAME';
    seed({ bank: [makeBankSummary({ bankName: name, accountNumber: '1234563844', closingBalanceDate: '2026-03-31' })] });
    const { container } = render(<NetPositionWidget />);
    const bankRow = screen.getByRole('group', { name: 'Recorded Bank Balance' });
    const identity = within(bankRow).getByRole('button', { name: `Bank account: ${name} · ****3844` });
    expect(within(bankRow).getByText('₹5,000')).toBeTruthy();
    expect(identity.querySelector('.truncate')?.textContent).toBe(name);
    expect(identity.querySelector('.shrink-0')?.textContent).toBe(' · ****3844');
    expect(bankRow.textContent).not.toContain('31 Mar 2026');
    expect(container.textContent).not.toContain('1234563844');
    expect(container.querySelector('[title]')).toBeNull();
    // Keyboard focus exposes the same full, masked identity as hover; click supports touch.
    fireEvent.focus(identity);
    expect((await screen.findByRole('tooltip')).textContent).toBe(`${name} · ****3844`);
    fireEvent.blur(identity);
    const details = within(bankRow).getByRole('button', { name: 'Bank balance details' });
    expect(details.className).not.toContain('text-amber-500');
    fireEvent.click(details);
    expect((await screen.findByRole('tooltip')).textContent).toContain('Reported closing-balance date: 31 Mar 2026');
  });

  it('retains an actual stale-balance warning in the bank row tooltip', async () => {
    seed({ bank: [makeBankSummary({ statementPeriodEnd: '2026-01-31' })] });
    render(<NetPositionWidget />);
    const details = screen.getByRole('button', { name: 'Bank balance details' });
    expect(details.className).toContain('text-amber-500');
    fireEvent.click(details);
    expect((await screen.findByRole('tooltip')).textContent).toContain('over 45 days old');
  });

  it('keeps a masked account visible when the bank name is missing and opens identity details on tap/click', async () => {
    seed({ bank: [makeBankSummary({ bankName: null, accountNumber: '1234563844' })] });
    render(<NetPositionWidget />);
    const identity = screen.getByRole('button', { name: 'Bank account: ****3844' });
    expect(identity.textContent).toBe('****3844');
    fireEvent.click(identity);
    expect((await screen.findByRole('tooltip')).textContent).toBe('****3844');
  });
});
