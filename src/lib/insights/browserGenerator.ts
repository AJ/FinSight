import { getClient } from '@/lib/llm/index';
import { OutputLimitError } from '@/lib/llm/client';
import { LLMError } from '@/lib/llm/types';
import type { LLMProvider } from '@/lib/llm/types';
import { getContextWindowInfo, estimateRequestBudget, overflowKind, getBudgetContext } from '@/lib/llm/contextWindow';
import { buildEvidencePrompt, getEvidenceSystemPrompt, parseEvidenceResponse } from './evidencePrompt';
import type { InsightEvidence } from './evidence';
import { getCurrencyByCode } from '@/lib/parsers/currencyDetector';

function evidenceCurrency(evidence: InsightEvidence) {
  if (evidence.monetaryIssue) throw new Error(evidence.monetaryIssue);
  const resolved = getCurrencyByCode(evidence.currencyCode);
  if (!resolved) throw new Error('Insights evidence has an unrecognized currency.');
  return resolved;
}

interface GenerateInsightsOptions {
  evidence: InsightEvidence;
  provider: LLMProvider;
  baseUrl: string;
  model?: string;
  signal?: AbortSignal;
}

export async function generateEvidenceInsights(options: GenerateInsightsOptions) {
  const { evidence } = options;
  const currency = evidenceCurrency(evidence);
  const prompt = buildEvidencePrompt(evidence);
  const { provider, baseUrl, model, signal } = options;
  if (!model?.trim()) {
    throw new Error('Insights generation requires a model. Configure a model in settings.');
  }
  const client = getClient(provider);

  const contextInfo = await getContextWindowInfo({
    provider,
    baseUrl,
    model,
  }, signal);

  const context = getBudgetContext({ provider, baseUrl, model }, 'insights', 0.05);
  // Allow for a short title, explanation, evidence references and JSON overhead.
  // Recalculate locally when the requested count changes the system message.
  const tokensPerInsight = 128;
  for (let count = 5; count >= 1; count--) {
    const systemPrompt = getEvidenceSystemPrompt(currency.symbol, count);
    const budget = estimateRequestBudget({
      context, contextLimit: contextInfo.contextLength,
      messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: prompt }],
      output: { kind: 'fixed', tokens: count * tokensPerInsight },
      taskOutputCap: contextInfo.contextLength === undefined ? undefined : 2000,
    });
    if (budget.status === 'does-not-fit') continue;

    const response = await client.generateWithUsage(baseUrl, model, prompt, {
      temperature: 0.05,
      stage: 'insights',
      maxOutputTokens: budget.maxOutputTokens,
      contextWindow: contextInfo.contextLength,
      responseFormat: 'text',
      systemPrompt,
      ...(signal ? { signal } : {}),
    });
    // Even a complete JSON object can be a partial answer at the output limit.
    if (response.finishReason === 'length') throw new OutputLimitError();
    return parseEvidenceResponse(response.text, evidence);
  }
  throw new LLMError(
    "There isn't enough room for insights. Increase the context length on your AI server or choose a model with a larger context window.",
    overflowKind(contextInfo.contextLength),
  );
}
