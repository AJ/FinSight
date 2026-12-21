import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { InsightsPanel } from '@/components/insights/InsightsPanel';
import { useInsightsStore } from '@/lib/store/insightsStore';
import { useTransactionStore } from '@/lib/store/transactionStore';
import { useSettingsStore } from '@/lib/store/settingsStore';
import { makeTransaction } from '@tests/unit/factories';
import { SourceType } from '@/types';

const fetchBoundary = vi.fn();
const emptyMessage = 'The supplied records did not support additional insights.';

function modelReply(insights: unknown[] = []) {
  return Response.json({ choices: [{ message: { content: JSON.stringify({ insights }) }, finish_reason: 'stop' }] });
}

beforeEach(() => {
  fetchBoundary.mockReset();
  vi.stubGlobal('fetch', fetchBoundary);
  useInsightsStore.getState().clear();
  useTransactionStore.setState({ transactions: [makeTransaction({ transactionSubType: 'purchase' })] });
  useSettingsStore.setState({
    llmProvider: 'lmstudio', llmServerUrl: 'http://localhost:1234', llmModel: 'test-model', llmModelContextLength: 16384,
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('Insights generation', () => {
  it('shows the primary purchase first, skips repeated references and excludes uncited findings', async () => {
    useTransactionStore.setState({ transactions: [
      makeTransaction({ merchant: 'Market', amount: 300, transactionSubType: 'purchase' }),
      makeTransaction({ merchant: 'Market', amount: 100, transactionSubType: 'purchase' }),
    ] });
    fetchBoundary.mockResolvedValueOnce(modelReply([{
      title: 'Largest purchase', description: 'One of two purchases.', type: 'anomaly',
      severity: 'info', evidenceIds: ['purchase-1', 'merchant-1', 'purchase-1', 'spending-total'],
    }]));
    render(<InsightsPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Generate Insights' }));
    fireEvent.click(await screen.findByText('Explore'));
    expect(screen.getAllByRole('heading', { level: 5 }).map(h => h.textContent)).toEqual([
      'Individual recorded purchase 1', 'Market', 'Recorded net spending',
    ]);
    expect(fetchBoundary).toHaveBeenCalledTimes(1);
  });

  it('explains a currency mismatch before and after generating the selected month', async () => {
    useTransactionStore.setState({ transactions: [
      makeTransaction({ date: '2024-01-12', sourceType: SourceType.CreditCard, localCurrency: 'USD' }),
      makeTransaction({ date: '2024-02-12', sourceType: SourceType.CreditCard, localCurrency: 'INR' }),
    ] });
    fetchBoundary.mockResolvedValueOnce(modelReply());
    render(<InsightsPanel scope="credit_card" endingMonth={new Date(2024, 1, 1)} months={1} />);
    expect(screen.getByText(/comparison.*INR.*USD/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Generate Insights' }));
    await screen.findByText(emptyMessage);
    expect(screen.getByText(/comparison.*INR.*USD/i)).toBeTruthy();
    expect(fetchBoundary).toHaveBeenCalledTimes(1);
  });

  it('shows a blocked-scope notice and sends no model request', () => {
    useTransactionStore.setState({ transactions: [
      makeTransaction({ localCurrency: 'INR' }), makeTransaction({ localCurrency: 'USD' }),
    ] });
    render(<InsightsPanel />);
    expect(screen.getByRole('status').textContent).toContain('Cannot combine billed currencies');
    expect(screen.queryByRole('button', { name: 'Generate Insights' })).toBeNull();
    expect(fetchBoundary).not.toHaveBeenCalled();
  });

  it('shows an empty success even when the request completes after unmount', async () => {
    let release!: (response: Response) => void;
    fetchBoundary.mockImplementation(() => new Promise<Response>(resolve => { release = resolve; }));
    const view = render(<InsightsPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Generate Insights' }));
    await vi.waitFor(() => expect(fetchBoundary).toHaveBeenCalledTimes(1));
    view.unmount();
    await act(async () => { release(modelReply()); });
    render(<InsightsPanel />);
    expect(screen.getByText(emptyMessage)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Regenerate' })).toBeTruthy();
    expect(useInsightsStore.getState().activeRequest).toBeNull();
    expect(fetchBoundary).toHaveBeenCalledTimes(1);
  });

  it('replaces a previous narrative with a successful empty result', async () => {
    fetchBoundary.mockResolvedValueOnce(modelReply([{
      title: 'Old finding', description: 'Recorded purchase.', type: 'anomaly',
      severity: 'info', evidenceIds: ['purchase-1'],
    }])).mockResolvedValueOnce(modelReply());
    render(<InsightsPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Generate Insights' }));
    await screen.findByText('Old finding');
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }));
    await screen.findByText(emptyMessage);
    expect(screen.queryByText('Old finding')).toBeNull();
  });

  it('shows a failure for the generation inputs and makes retry available', async () => {
    fetchBoundary.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Connection failed' } }), { status: 400 }));
    render(<InsightsPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Generate Insights' }));
    await screen.findByText(/Connection failed/);
    expect(screen.getByRole('button', { name: 'Try Again' })).toHaveProperty('disabled', false);
    expect(screen.queryByText(emptyMessage)).toBeNull();
  });

  it('lets the user cancel regeneration and restores the saved result', async () => {
    let release!: (response: Response) => void;
    fetchBoundary.mockResolvedValueOnce(modelReply())
      .mockImplementationOnce(() => new Promise<Response>(resolve => { release = resolve; }));
    render(<InsightsPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Generate Insights' }));
    await screen.findByText(emptyMessage);
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }));
    await vi.waitFor(() => expect(fetchBoundary).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel generation' }));
    expect(screen.getByText(emptyMessage)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Regenerate' })).toHaveProperty('disabled', false);
    await act(async () => { release(modelReply()); });
  });

  it('waits after a period change, keeps the old result scoped, and starts the new period only on click', async () => {
    useTransactionStore.setState({ transactions: [
      makeTransaction({ id: 'jan', date: '2024-01-15', sourceType: SourceType.CreditCard, transactionSubType: 'purchase' }),
      makeTransaction({ id: 'feb', date: '2024-02-15', sourceType: SourceType.CreditCard, transactionSubType: 'purchase' }),
    ] });
    let release!: (response: Response) => void;
    fetchBoundary.mockImplementationOnce(() => new Promise<Response>(resolve => { release = resolve; }))
      .mockResolvedValueOnce(modelReply());
    const view = render(<InsightsPanel scope="credit_card" endingMonth={new Date(2024, 0, 1)} months={1} />);
    fireEvent.click(screen.getByRole('button', { name: 'Generate Insights' }));
    await vi.waitFor(() => expect(fetchBoundary).toHaveBeenCalledTimes(1));

    view.rerender(<InsightsPanel scope="credit_card" endingMonth={new Date(2024, 1, 1)} months={1} />);
    const button = screen.getByRole('button', { name: 'Generate Insights' });
    expect(button).toHaveProperty('disabled', true);
    expect(screen.getByRole('status').textContent).toContain('Card insights are still generating for 2024-01-01 to 2024-01-31');
    fireEvent.click(button);
    await act(async () => { release(modelReply()); });
    expect(fetchBoundary).toHaveBeenCalledTimes(1);
    expect(screen.getByText(emptyMessage)).toBeTruthy();
    expect(screen.getByText('Insights are for 2024-01-01 to 2024-01-31.')).toBeTruthy();
    expect(screen.getByText(/You selected 2024-02-01 to 2024-02-29/)).toBeTruthy();
    expect(useInsightsStore.getState().results.credit_card?.evidence.start).toBe('2024-01-01');

    fireEvent.click(screen.getByRole('button', { name: 'Regenerate for selected period' }));
    await screen.findByText('Card spending · 2024-02-01 to 2024-02-29');
    expect(fetchBoundary).toHaveBeenCalledTimes(2);
    expect(useInsightsStore.getState().results.credit_card?.evidence.start).toBe('2024-02-01');
  });

  it('keeps the last viewed archived period across remount, failed regeneration and cancellation', async () => {
    useTransactionStore.setState({ transactions: [
      makeTransaction({ id: 'jan', date: '2024-01-15', sourceType: SourceType.CreditCard, transactionSubType: 'purchase' }),
      makeTransaction({ id: 'feb', date: '2024-02-15', sourceType: SourceType.CreditCard, transactionSubType: 'purchase' }),
      makeTransaction({ id: 'mar', date: '2024-03-15', sourceType: SourceType.CreditCard, transactionSubType: 'purchase' }),
    ] });
    const panel = (month: number) => <InsightsPanel scope="credit_card" endingMonth={new Date(2024, month, 1)} months={1} />;
    let release!: (response: Response) => void;
    fetchBoundary.mockResolvedValueOnce(modelReply())
      .mockResolvedValueOnce(modelReply())
      .mockResolvedValueOnce(Response.json({ error: { message: 'Connection failed' } }, { status: 400 }))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { release = resolve; }));
    const view = render(panel(0));
    fireEvent.click(screen.getByRole('button', { name: 'Generate Insights' }));
    await screen.findByText(emptyMessage);
    view.rerender(panel(1));
    const regenerate = () => screen.getByRole('button', { name: 'Regenerate for selected period' });
    fireEvent.click(regenerate());
    await screen.findByText('Card spending · 2024-02-01 to 2024-02-29');
    view.rerender(panel(0));
    expect(screen.getByText('Card spending · 2024-01-01 to 2024-01-31')).toBeTruthy();
    view.unmount();

    render(panel(2));
    const prior = 'Insights are for 2024-01-01 to 2024-01-31.';
    expect(screen.getByText(prior)).toBeTruthy();
    expect(fetchBoundary).toHaveBeenCalledTimes(2);
    fireEvent.click(regenerate());
    await screen.findByText(/Connection failed/);
    expect(screen.getByText(prior)).toBeTruthy();
    fireEvent.click(regenerate());
    await vi.waitFor(() => expect(fetchBoundary).toHaveBeenCalledTimes(4));
    expect(screen.getByText(prior)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel generation' }));
    await act(async () => { release(modelReply()); });
    expect(screen.getByText(prior)).toBeTruthy();
    expect(regenerate()).toHaveProperty('disabled', false);
  });
});
