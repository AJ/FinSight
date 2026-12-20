"use client";

import { useMemo } from "react";
import { Bar } from "react-chartjs-2";
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  BarElement,
  Tooltip,
  ChartOptions,
} from "chart.js";
import { GroupedSpending } from "@/lib/creditCard/dimensionalAnalysis";
import type { Currency } from '@/types';
import { useSettingsStore } from "@/lib/store/settingsStore";
import { formatCurrency } from "@/lib/currencyFormatter";
import { cn } from '@/lib/utils';

ChartJS.register(CategoryScale, LinearScale, BarElement, Tooltip);

interface SpendingBarChartProps {
  data: GroupedSpending[];
  className?: string;
  limitLabelWidth?: boolean;
  currency?: Currency;
}

/**
 * Spending Bar Chart
 *
 * Displays spending distribution as a bar chart.
 */
export function SpendingBarChart({
  data,
  className,
  limitLabelWidth = false,
  currency: suppliedCurrency,
}: SpendingBarChartProps) {
  const baseCurrency = useSettingsStore((state) => state.currency);
  const currency = suppliedCurrency ?? baseCurrency;


  const chartData = useMemo(() => {
    return {
      labels: data.map((d) => d.label),
      datasets: [
        {
          label: "Net spending after refunds",
          data: data.map((d) => d.amount),
          backgroundColor: data.map((d) => d.color || "#6b7280"),
          borderColor: data.map((d) => d.color || "#6b7280"),
          borderWidth: 0,
          borderRadius: 4,
          maxBarThickness: 28,
        },
      ],
    };
  }, [data]);

  const options: ChartOptions<"bar"> = useMemo(() => {
    return {
      indexAxis: "y",
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      color: '#a8a29e',
      interaction: { mode: 'nearest', axis: 'y', intersect: false },
      plugins: {
        legend: {
          display: false,
        },
        tooltip: {
          callbacks: {
            label: (context) => {
              const item = data[context.dataIndex];
              if (!item) return "";
              return ` ${formatCurrency(item.amount, currency)}${item.percentage === null ? '' : ` (${item.percentage.toFixed(1)}%)`}`;
            },
          },
        },
      },
      scales: {
        x: {
          display: true,
          type: 'linear',
          beginAtZero: true,
          grid: {
            display: true,
            color: context => context.tick.value === 0 ? '#a8a29e' : '#44403c',
          },
          ticks: {
            maxRotation: 0,
            minRotation: 0,
            callback: value => formatCurrency(Number(value), currency),
            font: {
              size: 14,
            },
          },
        },
        y: {
          display: true,
          type: 'category',
          beginAtZero: true,
          afterFit: limitLabelWidth ? scale => {
            scale.width = Math.min(scale.width, 200, Math.max(72, scale.chart.width * 0.3));
          } : undefined,
          grid: {
            display: false,
          },
          ticks: {
            callback: function (value) {
              const label = this.getLabelForValue(Number(value));
              if (!limitLabelWidth) return label;
              const availableWidth = Math.min(200, Math.max(72, this.chart.width * 0.3)) - 16;
              if (this.ctx.measureText(label).width <= availableWidth) return label;
              let shortened = label;
              while (shortened.length > 0 && this.ctx.measureText(`${shortened}…`).width > availableWidth) shortened = shortened.slice(0, -1);
              return `${shortened}…`;
            },
            font: {
              size: 14,
            },
          },
        },
      },
    };
  }, [currency, data, limitLabelWidth]);

  if (data.length === 0) {
    return (
      <div className={cn("flex items-center justify-center h-[200px] text-muted-foreground", className)}>
        No grouped spending in this period
      </div>
    );
  }

  return (
    <div role="region" aria-label="Spending analysis chart" tabIndex={0} className={cn("max-h-96 overflow-auto rounded focus-visible:outline-2 focus-visible:outline-ring", className)}>
      <div style={{ height: Math.max(280, data.length * 44 + 48) }}>
        <Bar role="img" aria-label="Net spending by group; use Table for amounts and transaction counts" data={chartData} options={options} />
      </div>
    </div>
  );
}
