import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateEvidenceInsights } from '@/lib/insights/browserGenerator';
import { runWithRetry } from '@/lib/parsers/retryEngine';
import { buildTransactionsPrompt } from '@/lib/parsers/extractTransactions';
import { validateTransactions } from '@/lib/verification/validationEngine';
import { fetchMock, planResponse, query, resetChat, startTurn } from '../chat/chatTurnTestSupport';

describe.each(['lmstudio', 'ollama'] as const)('%s interruption at the caller', provider => {
  const runtime = { provider, model: 'test-model', baseUrl: 'http://localhost:1234' };
  const interrupted = (content: unknown) => planResponse(content, provider,
    provider === 'lmstudio' ? 'content_filter' : 'cancelled');
  beforeEach(() => resetChat(provider));
  afterEach(() => vi.unstubAllGlobals());

  it('does not execute an interrupted but valid Chat plan', async () => {
    fetchMock.mockResolvedValueOnce(interrupted({ outcome: 'query', context: { kind: 'new' }, query }));
    const turn = startTurn();
    await turn.run();
    expect(turn.answer()?.content).toContain('unusable response');
    expect(turn.answer()?.queryContext).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('retains the calculation and flags an interrupted explanation', async () => {
    const wire = provider === 'lmstudio'
      ? 'data: {"choices":[{"delta":{"content":"First part"}}]}\n\ndata: {\n\ndata: [DONE]\n'
      : '{"message":{"content":"First part"},"done":false}\n{\n{"done":true}\n';
    fetchMock.mockResolvedValueOnce(planResponse({ outcome: 'query', context: { kind: 'new' },
      query: { ...query, answerStyle: 'explain' } }, provider)).mockResolvedValueOnce(new Response(wire));
    const turn = startTurn('Explain September spending');
    await turn.run();
    const text = turn.answer()?.content;
    expect(text).toContain('₹100');
    expect(text).toContain('First part');
    expect(text).toContain('Explanation could not be completed');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects interrupted Insights before interpreting the contents', async () => {
    fetchMock.mockResolvedValueOnce(interrupted({ insights: [] }));
    await expect(generateEvidenceInsights({ ...runtime, evidence: {
      version: 1, scope: 'all', currencyCode: 'INR', start: '2026-09-01', end: '2026-09-30',
      observedRows: 2, identity: 'september', findings: [{ id: 'food', family: 'category', scope: 'all',
        start: '2026-09-01', end: '2026-09-30', label: 'Dining', category: 'dining', facts: ['Total: INR 450'] }],
    } })).rejects.toMatchObject({ kind: 'invalid-response' });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('does not accept a complete-looking transaction from an interrupted extraction', async () => {
    const source = '1||Date||Description||Amount\n2||15/07/2025||Corner Cafe||117.30 Dr';
    fetchMock.mockImplementation(() => interrupted({ transactions: [
      { date: '2025-07-15', description: 'Corner Cafe', amount: 117.30, type: 'debit' },
    ] }));
    const result = await runWithRetry(buildTransactionsPrompt(source, 'credit_card', null), source,
      validateTransactions, { stage: 'cc_transactions', maxRetries: 3, contextWindowTokens: 16384,
        responseSchema: { type: 'object' }, schemaName: 'transactions', llmConfig: runtime });
    expect(result.success).toBe(false);
    expect(result.data).toBeNull();
    expect(result.errors.join(' ')).toContain('did not complete generation');
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
