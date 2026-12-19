import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { CardFeesAndCharges } from '@/components/creditCard/CardFeesAndCharges';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { getCurrencyByCode } from '@/lib/currencyFormatter';
import { makeCategory, makeTransaction } from '@tests/unit/factories';
import { SourceType } from '@/types';
import { paymentStatement } from '../../creditCard/paymentFixture';

const settings = useSettingsStore.getState();
const period = { start: new Date(2025, 9, 1), end: new Date(2025, 11, 31, 23, 59, 59, 999) };
const props = { period, periodLabel: 'Oct 2025 – Dec 2025' };
const fee = (input: Parameters<typeof makeTransaction>[0] = {}) => makeTransaction({
  date: '2025-11-14', sourceType: SourceType.CreditCard, transactionSubType: 'charge',
  category: makeCategory('fees'), amount: 500, description: 'CONSOLIDATED FCY MARKUP FEE (Ref# VT251114)', ...input,
}).cloneWith({ cardIssuer: 'Issuer', cardLastFour: '1234' });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 9, 29, 12));
  useSettingsStore.setState({ currency: getCurrencyByCode('INR') });
});
afterEach(() => { cleanup(); vi.useRealTimers(); useSettingsStore.setState(settings, true); });

describe('Card Fees & Charges presentation', () => {
  it('shows saved descriptions, separates unlinked taxes and does not add statement amounts', () => {
    render(<CardFeesAndCharges {...props} transactions={[fee(), fee({ id: 'tax', category: makeCategory('taxes'), amount: 90, description: 'IGST-VPS251114' })]}
      statements={[paymentStatement({ statementDate: new Date(2025, 11, 2), interestCharged: 500, lateFee: 500 })]} />);
    expect(screen.getByRole('status', { name: 'Net fee and charge transactions' }).textContent).toBe('₹500');
    fireEvent.click(screen.getByRole('button', { name: 'View charges for Issuer ****1234' }));
    const dialog = screen.getByRole('dialog');
    const description = within(dialog).getByRole('cell', { name: /CONSOLIDATED FCY MARKUP FEE/ });
    expect(description.childNodes[0].textContent).toBe('CONSOLIDATED FCY MARKUP FEE (Ref# VT251114)');
    expect(within(dialog).getByText('Tax transactions (unlinked)')).toBeTruthy();
    expect(within(dialog).getByText('IGST-VPS251114')).toBeTruthy();
    expect(dialog.textContent).not.toMatch(/GST on|Fully reversed/);
  });

  it('keeps credits in zero/negative net totals without claiming which fee was reversed', () => {
    const credit = fee({ id: 'credit', amount: 500, type: 'credit', transactionSubType: 'refund', description: 'FEE CREDIT' });
    const view = render(<CardFeesAndCharges {...props} transactions={[fee(), credit]} statements={[]} />);
    expect(screen.getByRole('status', { name: 'Net fee and charge transactions' }).textContent).toBe('₹0');
    expect(screen.getByRole('button', { name: 'View charges for Issuer ****1234' })).toBeTruthy();
    expect(screen.getByText('Includes credit entries')).toBeTruthy();
    view.rerender(<CardFeesAndCharges {...props} transactions={[credit]} statements={[]} />);
    expect(screen.getByRole('status', { name: 'Net fee and charge transactions' }).textContent).toBe('-₹500');
  });

  it('does not create zero/unavailable card rows from purchases, taxes or zero charge entries', () => {
    render(<CardFeesAndCharges {...props} transactions={[fee({ amount: 0 }), fee({ category: makeCategory('taxes') }),
      fee({ transactionSubType: 'purchase', category: makeCategory('shopping'), description: 'ANNUAL FEE' })]} statements={[]} />);
    expect(screen.getByText('No transactions classified as fees or charges.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^View charges for/ })).toBeNull();
    expect(screen.queryByRole('status', { name: 'Net fee and charge transactions' })).toBeNull();
  });

  it('keeps statement dates, known zeros and missing fields distinct, excluding future/undated evidence', () => {
    const current = { start: new Date(2026, 9, 1), end: new Date(2026, 9, 31, 23, 59, 59, 999) };
    render(<CardFeesAndCharges period={current} periodLabel="Oct 2026" transactions={[]} statements={[
      paymentStatement({ id: 'past', statementDate: new Date(2026, 9, 29, 11), interestCharged: null, lateFee: 0 }),
      paymentStatement({ id: 'future', statementDate: new Date(2026, 9, 29, 13), interestCharged: 999 }),
      paymentStatement({ id: 'undated', statementDate: null, statementPeriod: { start: null, end: null } }),
    ]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Statement figures' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Separate from transaction totals; amounts may overlap.')).toBeTruthy();
    expect(within(dialog).getByText('Not recorded')).toBeTruthy();
    expect(within(dialog).getByText('₹0')).toBeTruthy();
    expect(within(dialog).getByText('1 undated statement(s) excluded.')).toBeTruthy();
    expect(dialog.textContent).not.toContain('999');
  });

  it('blocks a cross-currency headline while preserving individual card currency', () => {
    const usd = fee({ id: 'usd', currency: getCurrencyByCode('USD'), localCurrency: 'USD', amount: 10 })
      .cloneWith({ cardIssuer: 'Other issuer', cardLastFour: '5678' });
    render(<CardFeesAndCharges {...props} transactions={[fee(), usd]} statements={[]} />);
    expect(screen.getByRole('status', { name: 'Net fee and charge transactions' }).textContent).toBe('Not available');
    expect(screen.getByRole('button', { name: 'View charges for Other issuer ****5678' }).textContent).toContain('$10');
    expect(screen.getByRole('button', { name: 'View charges for Issuer ****1234' }).textContent).toContain('₹500');
  });

  it.each(['debit', 'credit'] as const)('keeps a USD-only %s and its empty counterpart in USD', type => {
    const row = fee({ type, amount: 10, transactionSubType: type === 'debit' ? 'charge' : 'refund',
      currency: getCurrencyByCode('USD'), localCurrency: 'USD' });
    render(<CardFeesAndCharges {...props} transactions={[row]} statements={[]} />);
    fireEvent.click(screen.getByRole('button', { name: 'View charges for Issuer ****1234' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getAllByRole('definition').map(el => el.textContent)).toEqual(
      type === 'debit' ? ['$10', '$0', '$10'] : ['$0', '$10', '-$10']);
  });

  it('keeps mixed-currency sides separate and withholds the net for a single card', () => {
    const refund = fee({ id: 'credit', type: 'credit', transactionSubType: 'refund',
      amount: 10, currency: getCurrencyByCode('USD'), localCurrency: 'USD' });
    render(<CardFeesAndCharges {...props} transactions={[fee(), refund]} statements={[]} />);
    fireEvent.click(screen.getByRole('button', { name: 'View charges for Issuer ****1234' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getAllByRole('definition').map(el => el.textContent)).toEqual(['₹500', '$10', 'Not available']);
    expect(dialog.getByRole('status').textContent).toContain('No conversion applied');
  });

  it('escapes descriptions and handles missing identities or absent dated history', () => {
    const row = fee({ description: '<img src=x onerror=alert(1)>' }).cloneWith({ cardIssuer: undefined, cardLastFour: undefined });
    const view = render(<CardFeesAndCharges {...props} transactions={[row]} statements={[]} />);
    fireEvent.click(screen.getByRole('button', { name: 'View charges for Unknown card' }));
    expect(screen.getByText('Entries lack a saved card identity and may belong to multiple cards.')).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
    view.unmount();
    const empty = render(<CardFeesAndCharges transactions={[]} statements={[]} period={null} periodLabel="" />);
    expect(empty.container.textContent).toBe('');
  });
});
