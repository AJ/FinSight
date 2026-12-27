import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';

import { bankRow, cardStatement, INR } from '../../../e2e/helpers/uiFixtures';
import SettingsPage from '@/app/settings/page';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useCreditCardStore } from '@/lib/store/creditCardStore';
import { useBudgetStore } from '@/lib/store/budgetStore';

function seedSettings() {
  useSettingsStore.setState({
    currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
    llmServerUrl: '',
    llmModel: null,
  });
}

describe('SettingsPage — base currency lock', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    useTransactionStore.setState({ transactions: [], bankSummaries: [] });
    useCreditCardStore.setState({ statements: [] });
    useBudgetStore.setState({ periods: {} });
    seedSettings();
  });
  afterEach(() => vi.restoreAllMocks());

  it('offers currency selection before any import', async () => {
    render(<SettingsPage />);
    await waitFor(() => expect(screen.getByLabelText('Currency').hasAttribute('disabled')).toBe(false));
    expect(screen.getByText(/Choose your base currency before importing statements/)).toBeTruthy();
  });

  it.each([
    ['transaction-storage', { state: { transactions: [bankRow()], bankSummaries: [] } }],
    ['transaction-storage', { state: { transactions: [], bankSummaries: [{
      id: 'summary', accountNumber: '1234', bankName: 'Example Bank', statementDate: '2025-11-30',
      openingBalance: 5000, closingBalance: 3000, statementPeriodStart: '2025-11-01', statementPeriodEnd: '2025-11-30',
    }] } }],
    ['credit-card-storage', { state: { statements: [cardStatement] } }],
    ['review-session-v1', { transactions: [bankRow()], currency: INR, format: 'csv',
      statementType: 'bank', fileName: 'bank.csv', parseDate: '2025-11-30T00:00:00Z', warnings: [] }],
  ])('disables currency with an explanation for %s', async (key, value) => {
    const storage = key === 'review-session-v1' ? sessionStorage : localStorage;
    storage.setItem(key, JSON.stringify(value));
    render(<SettingsPage />);
    await waitFor(() => expect(screen.getByLabelText('Currency').hasAttribute('disabled')).toBe(true));
    expect(await screen.findByText(/Base currency cannot be changed while imported statements/)).toBeTruthy();
    expect(screen.getByLabelText('Currency').getAttribute('aria-describedby')).toBe('base-currency-explanation');
  });

  it('explains a budget-only lock and clears only budgets after confirmation', async () => {
    useBudgetStore.getState().setIncome('2026-04', 1000);
    useBudgetStore.getState().savePeriod('2026-04');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    render(<SettingsPage />);
    expect(await screen.findByText(/Base currency cannot be changed while saved budgets exist/)).toBeTruthy();
    expect(screen.getByLabelText('Currency').hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Clear saved budgets' }));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Clear the saved budget for April 2026?'));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('amounts and allocations will be lost'));
    await waitFor(() => expect(screen.getByLabelText('Currency').hasAttribute('disabled')).toBe(false));
    expect(Object.keys(useBudgetStore.getState().periods)).toHaveLength(0);
  });

  it('keeps saved budgets and the lock if clearing is cancelled', async () => {
    useBudgetStore.getState().setIncome('2026-04', 1000);
    useBudgetStore.getState().savePeriod('2026-04');
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<SettingsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Clear saved budgets' }));
    expect(screen.getByLabelText('Currency').hasAttribute('disabled')).toBe(true);
    expect(useBudgetStore.getState().periods['2026-04'].income).toBe(1000);
  });
  it('ignores unrelated writes but updates the lock on relevant events, storage clear and focus', () => {
    render(<SettingsPage />);
    const read = vi.spyOn(Storage.prototype, 'getItem');
    for (const key of ['chat-storage', 'insights-storage', 'unrelated']) {
      fireEvent(window, new StorageEvent('storage', { key }));
    }
    expect(read).not.toHaveBeenCalledWith('transaction-storage');
    const currency = screen.getByLabelText('Currency');
    localStorage.setItem('credit-card-storage', JSON.stringify({ state: { statements: [cardStatement] } }));
    fireEvent(window, new StorageEvent('storage', { key: 'credit-card-storage' }));
    expect(currency.hasAttribute('disabled')).toBe(true);
    localStorage.clear();
    fireEvent(window, new StorageEvent('storage', { key: null }));
    expect(currency.hasAttribute('disabled')).toBe(false);
    localStorage.setItem('transaction-storage', JSON.stringify({ state: { transactions: [bankRow()] } }));
    fireEvent.focus(window);
    expect(currency.hasAttribute('disabled')).toBe(true);
  });

  it('cancels deletion if a budget changes during confirmation even with the same month count', async () => {
    useBudgetStore.getState().savePlan('2026-04', { income: 1000, allocations: [], hiddenCategories: [] });
    vi.spyOn(window, 'confirm').mockImplementation(() => {
      const saved = JSON.parse(localStorage.getItem('budget-storage')!);
      saved.state.periods['2026-04'].income = 1500;
      localStorage.setItem('budget-storage', JSON.stringify(saved));
      return true;
    });
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
    render(<SettingsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Clear saved budgets' }));
    expect(alert).toHaveBeenCalledWith(expect.stringContaining('No budgets were cleared'));
    expect(JSON.parse(localStorage.getItem('budget-storage')!).state.periods['2026-04'].income).toBe(1500);
    expect(screen.getByLabelText('Currency').hasAttribute('disabled')).toBe(true);
  });
  it('does not promise a currency change when saved data cannot be checked after budget deletion', async () => {
    useBudgetStore.getState().savePlan('2026-04', { income: 1000, allocations: [], hiddenCategories: [] });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
    render(<SettingsPage />);
    const button = await screen.findByRole('button', { name: 'Clear saved budgets' });
    const read = Storage.prototype.getItem;
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
      const value = read.call(this, key);
      if (key === 'budget-storage' && value && !Object.keys(JSON.parse(value).state.periods).length) {
        throw new DOMException('Read refused', 'SecurityError');
      }
      return value;
    });
    fireEvent.click(button);
    expect(alert).toHaveBeenCalledWith(expect.stringContaining('still locked'));
    expect(screen.getByLabelText('Currency').hasAttribute('disabled')).toBe(true);
    expect(screen.getByText(/until saved data can be checked/)).toBeTruthy();
  });
});
