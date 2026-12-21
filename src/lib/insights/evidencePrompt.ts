import type { Insight, InsightType } from './types';
import type { EvidenceFamily, InsightEvidence } from './evidence';

const typeForFamily: Record<EvidenceFamily, InsightType> = {
  category: 'category_trend',
  period: 'period_comparison',
  merchant: 'merchant_insight',
  purchase: 'anomaly',
  budget: 'budget_alert',
};

export function getEvidenceSystemPrompt(symbol: string, limit = 5): string {
  return `You explain calculated spending findings from imported records. Return one JSON object with an "insights" array of up to ${limit} useful insight${limit === 1 ? '' : 's'}. If none are supported, return {"insights":[]}. Interpret concentrations and changes, but never invent a cause, cadence, subscription, fraud, duplicate, missing income or financial-health diagnosis. Advice is optional.

Every insight must cite one or more evidenceIds supplied in the user message. Use the fact's exact source and date window; an overall budget includes bank and card spending plus qualifying bank investments even on the card page. A sampled purchase is not every purchase. Other is a valid miscellaneous category, not proof of unclassified transactions. A category share uses all positive category totals, not net spending. Card cashback is already deducted from net card spending but not allocated to categories or budget activity. No weekday findings are supplied; do not discuss weekday habits or totals. Missing imported records do not establish zero activity or complete coverage.

Respect the supplied notices about excluded transactions and unavailable comparisons. Never infer a missing comparison. Use ${symbol} for amounts. Keep titles short, descriptions to one or two sentences, and give evidence rather than generic advice. Respond with JSON only:
{"insights":[{"type":"category_trend","title":"...","description":"...","severity":"info","category":"groceries","evidenceIds":["category-groceries"]}]}
Copy type from insightType on the first finding you cite. Copy its category exactly if present. Otherwise omit category, even if the finding ID resembles a category. Use a single severity string from "info", "warning" or "positive".`;
}

export function buildEvidencePrompt(evidence: InsightEvidence): string {
  return JSON.stringify({
    scope: evidence.scope === 'all' ? 'all recorded bank and card spending' : 'recorded card spending',
    currency: evidence.currencyCode,
    mainWindow: { start: evidence.start, end: evidence.end },
    observedRows: evidence.observedRows,
    budgetNotice: evidence.budgetNotice,
    comparisonNotice: evidence.comparisonNotice,
    findings: evidence.findings.map(finding => ({
      id: finding.id, family: finding.family, insightType: typeForFamily[finding.family], scope: finding.scope,
      start: finding.start, end: finding.end, label: finding.label,
      facts: finding.facts, category: finding.category,
    })),
  });
}

function parseObject(response: string): unknown {
  try { return JSON.parse(response); } catch { /* Try a fenced or wrapped object. */ }
  const fenced = response.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try { return JSON.parse(fenced[1].trim()); } catch { /* Try object extraction. */ }
  }
  const first = response.indexOf('{');
  const last = response.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try { return JSON.parse(response.slice(first, last + 1)); } catch { /* Report parse failure. */ }
  }
  throw new Error('Insights response was not valid JSON and could not be parsed.');
}

export function parseEvidenceResponse(response: string, evidence: InsightEvidence): {
  insights: Insight[]; rejected: number;
} {
  const parsed = parseObject(response);
  if (!parsed || typeof parsed !== 'object' ||
      !Array.isArray((parsed as { insights?: unknown }).insights)) {
    throw new Error('Insights response did not contain an insights array.');
  }
  const raw = (parsed as { insights: unknown[] }).insights;
  const facts = new Map(evidence.findings.map(finding => [finding.id, finding]));
  const valid: Insight[] = [];
  let rejected = 0;
  for (const entry of raw) {
    if (valid.length >= 5) { rejected++; continue; }
    if (!entry || typeof entry !== 'object') { rejected++; continue; }
    const item = entry as Record<string, unknown>;
    const ids = item.evidenceIds;
    const type = item.type;
    if (typeof item.title !== 'string' || !item.title.trim() ||
        typeof item.description !== 'string' || !item.description.trim() ||
        typeof item.severity !== 'string' || !['info', 'warning', 'positive'].includes(item.severity) ||
        !Array.isArray(ids) || ids.length === 0 ||
        !ids.every(id => typeof id === 'string' && facts.has(id)) ||
        typeForFamily[facts.get(ids[0] as string)!.family] !== type) {
      rejected++;
      continue;
    }
    const primary = facts.get(ids[0] as string)!;
    if (item.category !== undefined && (typeof item.category !== 'string' ||
        !primary.category || item.category !== primary.category)) {
      rejected++;
      continue;
    }
    valid.push({
      id: `insight-${evidence.identity}-${valid.length}`,
      type: type as InsightType,
      title: item.title.trim(),
      description: item.description.trim(),
      severity: item.severity as Insight['severity'],
      category: primary.category,
      evidenceIds: ids as string[],
    });
  }
  if (raw.length > 0 && valid.length === 0) {
    throw new Error('The model returned insights without valid supporting evidence. Regenerate to try again.');
  }
  return { insights: valid, rejected };
}
