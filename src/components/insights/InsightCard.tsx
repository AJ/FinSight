'use client';

import { motion } from 'framer-motion';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import type { Insight, InsightType } from '@/lib/insights/types';
import type { EvidenceFinding } from '@/lib/insights/evidence';
import type { Currency } from '@/types';
import { formatCurrency } from '@/lib/currencyFormatter';
import { format, parseISO } from 'date-fns';
import { getCategoryById } from '@/lib/categorization/categories';
import {
  TrendingUp,
  TrendingDown,
  AlertTriangle,
  Lightbulb,
  Store,
  AlertCircle,
  ChevronDown,
} from 'lucide-react';
import { cn } from '@/lib/utils';

const typeIcons: Record<InsightType, React.ReactNode> = {
  category_trend: <TrendingUp className="w-4 h-4" />,
  merchant_insight: <Store className="w-4 h-4" />,
  anomaly: <AlertCircle className="w-4 h-4" />,
  budget_alert: <AlertTriangle className="w-4 h-4" />,
  period_comparison: <TrendingDown className="w-4 h-4" />,
};

const severityColors: Record<string, { bg: string; text: string; border: string }> = {
  positive: {
    bg: 'bg-success/10',
    text: 'text-success',
    border: 'border-success/20',
  },
  warning: {
    bg: 'bg-warning/10',
    text: 'text-warning',
    border: 'border-warning/20',
  },
  info: {
    bg: 'bg-muted/50',
    text: 'text-muted-foreground',
    border: 'border-muted',
  },
};

interface InsightCardProps {
  insight: Insight;
  index: number;
  evidence?: EvidenceFinding[];
  currency: Currency;
}

function displayValue(value: number, unit: 'currency' | 'percent' | 'count', currency: Currency): string {
  if (unit === 'currency') return formatCurrency(value, currency);
  if (unit === 'percent') return `${value.toFixed(1)}%`;
  return value.toLocaleString();
}

function dateRange(finding: EvidenceFinding): string {
  const start = format(parseISO(finding.start), 'd MMM yyyy');
  if (finding.start === finding.end) return start;
  return `${start} – ${format(parseISO(finding.end), 'd MMM yyyy')}`;
}

export function InsightCard({ insight, index, evidence = [], currency }: InsightCardProps) {
  const colors = severityColors[insight.severity] || severityColors.info;
  const icon = typeIcons[insight.type] || <Lightbulb className="w-4 h-4" />;
  const displayEvidence = evidence.flatMap(finding => finding.display ? [{ finding, display: finding.display }] : []);
  const categoryInfo = insight.category ? getCategoryById(insight.category) : undefined;

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3, delay: index * 0.1 }}
    >
      <Card className={cn('border', colors.border)}>
        <CardContent className="p-4">
          <div className="flex items-start gap-3">
            <div className={cn('p-2 rounded-lg shrink-0', colors.bg, colors.text)}>
              {icon}
            </div>
            <div className="flex-1 min-w-0 [overflow-wrap:anywhere]">
              <div className="flex flex-wrap items-center gap-2 mb-1">
                <h4 className="min-w-0 font-medium text-sm">{insight.title}</h4>
                {categoryInfo && (
                  <Badge
                    variant="outline"
                    className="max-w-full whitespace-normal text-xs"
                    style={{
                      borderColor: categoryInfo.color,
                      color: categoryInfo.color,
                      backgroundColor: categoryInfo.color ? `${categoryInfo.color}15` : undefined,
                    }}
                  >
                    {categoryInfo.name}
                  </Badge>
                )}
              </div>
              <p className="text-sm text-muted-foreground">{insight.description}</p>
              {displayEvidence.length > 0 && <details className="group mt-3 border-t border-border/60 text-sm">
                <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1.5 rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                  Explore <ChevronDown aria-hidden="true" className="size-4 transition-transform group-open:rotate-180" />
                </summary>
                <div className="space-y-3 pb-1">
                  {displayEvidence.map(({ finding, display }) => <section key={finding.id}
                    className="rounded-lg border border-border/70 bg-muted/20 p-3">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                      <h5 className="font-medium text-foreground">{finding.label}</h5>
                      <span className="text-sm text-muted-foreground">{finding.scope === 'overall_budget' ? 'Overall budget · all accounts' : finding.scope === 'credit_card' ? 'Card transactions' : 'All recorded transactions'}</span>
                    </div>
                    <p className="mt-0.5 text-sm text-muted-foreground">{dateRange(finding)}</p>
                    <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
                      {display.measures.map(measure => <div key={`${measure.label}-${measure.unit}`} className="min-w-0">
                        <dt className="text-sm text-muted-foreground">{measure.label}</dt>
                        <dd className="mt-0.5 break-words font-medium tabular-nums text-foreground">
                          {displayValue(measure.value, measure.unit, currency)}
                        </dd>
                      </div>)}
                    </dl>
                    {display.context && <p className="mt-3 border-t border-border/60 pt-2 text-sm leading-relaxed text-muted-foreground">
                      {display.context}
                    </p>}
                  </section>)}
                </div>
              </details>}
            </div>
          </div>
        </CardContent>
      </Card>
    </motion.div>
  );
}
