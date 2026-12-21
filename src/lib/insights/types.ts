/**
 * Types for AI-powered spending insights.
 */

export type InsightType =
  | 'category_trend'
  | 'merchant_insight'
  | 'anomaly'
  | 'budget_alert'
  | 'period_comparison';

export type InsightSeverity = 'info' | 'warning' | 'positive';

export interface Insight {
  id: string;
  type: InsightType;
  title: string;
  description: string;
  severity: InsightSeverity;
  category?: string;
  data?: Record<string, unknown>;
  evidenceIds?: string[];
}
