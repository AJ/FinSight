import type { monthlyActivity } from './historyMoney';
import { subMonths, startOfMonth } from 'date-fns';
import { monthKey } from '@/lib/dateFormatter';
import { historyAmount } from './historyMoney';
import type { ProgressEntry } from './progressCalculation';

export interface SparklinePoint {
  month: string;
  amount: number;
}

export function computeSparklineData(
  history: ReturnType<typeof monthlyActivity>,
  categoryId: string,
  months: number = 5,
  referenceDate: Date = new Date()
): SparklinePoint[] {
  const points: SparklinePoint[] = [];

  for (let i = months - 1; i >= 0; i--) {
    const targetMonth = monthKey(subMonths(startOfMonth(referenceDate), i));
    const spent = historyAmount(history.categories.get(categoryId)?.get(targetMonth) ?? BigInt(0), history.scale);

    points.push({ month: targetMonth, amount: spent });
  }

  return points;
}

export interface SparklineSVGPoints {
  polyline: string;
  dots: Array<{ x: number; y: number }>;
  zeroY: number;
}

export function computeSparklineSVGPoints(
  data: SparklinePoint[],
  width: number = 100,
  height: number = 28,
  paddingX: number = 5,
  paddingTop: number = 6,
  paddingBottom: number = 6,
): SparklineSVGPoints {
  if (data.length < 2) {
    return { polyline: '', dots: [], zeroY: height - paddingBottom };
  }

  const min = Math.min(0, ...data.map(p => p.amount));
  const max = Math.max(0, ...data.map(p => p.amount));
  const range = max - min || 1;
  const drawWidth = width - paddingX * 2;
  const drawHeight = height - paddingTop - paddingBottom;

  const dots = data.map((p, i) => ({
    x: paddingX + (i / (data.length - 1)) * drawWidth,
    y: height - paddingBottom - ((p.amount - min) / range) * drawHeight,
  }));

  const polyline = dots.map((d) => `${d.x},${d.y}`).join(' ');

  return { polyline, dots, zeroY: height - paddingBottom - (-min / range) * drawHeight };
}

export function getSparklineColor(status: ProgressEntry['status']): string {
  if (status === 'over-budget') return '#ef4444';
  if (status === 'fully-used') return '#3b82f6';
  if (status === 'warning') return '#eab308';
  return '#22c55e';
}
