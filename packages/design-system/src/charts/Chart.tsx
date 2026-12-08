import {
  type ActiveElement,
  BarController,
  BarElement,
  CategoryScale,
  type ChartConfiguration,
  type ChartEvent,
  Chart as ChartJS,
  Filler,
  Legend,
  LinearScale,
  LineController,
  LineElement,
  PointElement,
  Tooltip,
  type TooltipItem,
} from "chart.js";
import { useEffect, useRef, useState } from "react";
import { cn } from "../lib/utils.ts";
import {
  type ChartTheme,
  type ChartTone,
  normalizeChartColor,
  observeChartTheme,
  resolveChartTheme,
  resolveSeriesColor,
  type StyleReader,
  themesEqual,
} from "./theme.ts";

/** Supported Chart.js visualization modes for Magnesium `<Chart />`. */
export type ChartType = "bar" | "line";

/** One plotted data series passed to `<Chart />`. */
export interface ChartDataset {
  readonly label: string;
  readonly data: readonly (number | null)[];
  /** Explicit CSS color (`#hex`, `rgb(...)`, `oklch(...)`, or `var(--...)`). */
  readonly color?: string;
  /** Semantic Magnesium tone resolved against the active theme. */
  readonly tone?: ChartTone;
  /** Fill the area beneath a line series (defaults to `false`). */
  readonly fill?: boolean;
  /** Explicit fill color override. */
  readonly backgroundColor?: string;
  /** Explicit stroke color override. */
  readonly borderColor?: string;
  /** Optional stack group id when `stacked` is enabled (defaults to `"stack"`). */
  readonly stack?: string;
  /** Optional dash pattern for line strokes (e.g., `[4, 4]`). */
  readonly borderDash?: readonly number[];
  /** Optional Bezier curve tension for line series (`0` for sharp segments, defaults to `0.15`). */
  readonly tension?: number;
}

/** Drill-down payload emitted when a user clicks a bar or line point. */
export interface ChartClickPayload {
  readonly label: string;
  readonly datasetLabel: string;
  readonly datasetIndex: number;
  readonly index: number;
  readonly value: number;
}

/** Props for Magnesium's theme-aware, lazy-loaded `<Chart />` component. */
export interface ChartProps {
  readonly type: ChartType;
  readonly stacked?: boolean;
  readonly labels: readonly string[];
  readonly datasets: readonly ChartDataset[];
  readonly height?: number;
  readonly formatValue?: (value: number) => string;
  readonly onItemClick?: (payload: ChartClickPayload) => void;
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly showLegend?: boolean;
  readonly emptyText?: string;
  readonly indexAxis?: "x" | "y";
}

/** Input contract for the pure `buildChartConfig` builder. */
export interface BuildChartConfigInput {
  readonly type: ChartType;
  readonly stacked?: boolean;
  readonly labels: readonly string[];
  readonly datasets: readonly ChartDataset[];
  readonly theme: ChartTheme;
  readonly style?: StyleReader | null;
  readonly formatValue?: (value: number) => string;
  readonly showLegend?: boolean;
  readonly indexAxis?: "x" | "y";
  readonly interactive?: boolean;
  readonly onClick?: (event: ChartEvent, elements: ActiveElement[], chart: ChartJS) => void;
  readonly onHover?: (event: ChartEvent, elements: ActiveElement[], chart: ChartJS) => void;
}

let controllersRegistered = false;

/** Registers strictly the Chart.js controllers, elements, scales, and plugins needed by `<Chart />`. */
export function ensureChartRegistered(): void {
  if (controllersRegistered) return;
  ChartJS.register(
    BarController,
    BarElement,
    LineController,
    LineElement,
    PointElement,
    CategoryScale,
    LinearScale,
    Tooltip,
    Legend,
    Filler,
  );
  controllersRegistered = true;
}

/** Compact default numeric formatter for chart axes and tooltips. */
export function defaultFormatChartValue(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) {
    return `${(value / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}B`;
  }
  if (abs >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (abs >= 10_000) {
    return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  if (Number.isInteger(value)) return value.toLocaleString();
  if (abs >= 100) return Math.round(value).toLocaleString();
  if (abs >= 10) return Number(value.toFixed(1)).toLocaleString();
  return Number(value.toFixed(2)).toLocaleString();
}

function buildClickPayload(
  labels: readonly string[],
  datasets: readonly ChartDataset[],
  datasetIndex: number,
  index: number,
): ChartClickPayload | null {
  const dataset = datasets[datasetIndex];
  if (!dataset) return null;
  const raw = dataset.data[index];
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return {
    label: labels[index] ?? "",
    datasetLabel: dataset.label,
    datasetIndex,
    index,
    value: raw,
  };
}

/**
 * Pure Chart.js configuration builder shared by `<Chart />` and unit tests.
 * Keeps `animation: false`, `maintainAspectRatio: false`, and live Magnesium theme tokens.
 */
export function buildChartConfig(
  input: BuildChartConfigInput,
): ChartConfiguration<ChartType, (number | null)[], string> {
  const {
    type,
    stacked = false,
    labels,
    datasets,
    theme,
    style = null,
    formatValue = defaultFormatChartValue,
    showLegend,
    indexAxis = "x",
    interactive = false,
    onClick,
    onHover,
  } = input;

  const isHorizontal = type === "bar" && indexAxis === "y";
  const legendVisible = showLegend ?? datasets.length > 1;
  const denseLine = type === "line" && labels.length > 24;

  const chartDatasets = datasets.map((ds, idx) => {
    const baseColor = resolveSeriesColor(ds, idx, theme, style);
    const strokeColor = ds.borderColor ? normalizeChartColor(ds.borderColor, baseColor) : baseColor;

    if (type === "bar") {
      const fillColor = ds.backgroundColor
        ? normalizeChartColor(ds.backgroundColor, baseColor)
        : normalizeChartColor(baseColor, baseColor, 0.88);
      return {
        label: ds.label,
        data: [...ds.data],
        backgroundColor: fillColor,
        hoverBackgroundColor: baseColor,
        borderColor: strokeColor,
        borderWidth: 0,
        borderRadius: stacked ? 0 : 3,
        maxBarThickness: 36,
        ...(stacked ? { stack: ds.stack ?? "stack" } : {}),
      };
    }

    const fillEnabled = Boolean(ds.fill);
    const fillColor = ds.backgroundColor
      ? normalizeChartColor(ds.backgroundColor, baseColor)
      : normalizeChartColor(baseColor, baseColor, fillEnabled ? 0.16 : 0.88);
    return {
      label: ds.label,
      data: [...ds.data],
      borderColor: strokeColor,
      backgroundColor: fillColor,
      borderWidth: 2,
      tension: ds.tension ?? 0.15,
      fill: fillEnabled ? (stacked && idx > 0 ? "-1" : "origin") : false,
      spanGaps: false,
      pointRadius: denseLine ? 0 : 2.5,
      pointHoverRadius: 4.5,
      pointHitRadius: 10,
      pointBackgroundColor: theme.surface,
      pointBorderColor: strokeColor,
      pointBorderWidth: 1.75,
      pointHoverBackgroundColor: strokeColor,
      pointHoverBorderColor: theme.surface,
      pointHoverBorderWidth: 1.5,
      ...(ds.borderDash ? { borderDash: [...ds.borderDash] } : {}),
      ...(stacked ? { stack: ds.stack ?? "stack" } : {}),
    };
  });

  const categoryScale = {
    stacked,
    grid: {
      display: false,
    },
    border: {
      display: true,
      color: theme.border,
    },
    ticks: {
      color: theme.mutedForeground,
      font: {
        family: theme.monoFont,
        size: 11,
      },
      maxRotation: 0,
      autoSkip: true,
      autoSkipPadding: 12,
    },
  };

  const valueScale = {
    stacked,
    beginAtZero: true,
    border: {
      display: false,
    },
    grid: {
      color: theme.grid,
      lineWidth: 1,
    },
    ticks: {
      color: theme.mutedForeground,
      font: {
        family: theme.monoFont,
        size: 11,
      },
      maxTicksLimit: 5,
      callback: (tickValue: string | number) => {
        const numeric = typeof tickValue === "number" ? tickValue : Number(tickValue);
        return Number.isFinite(numeric) ? formatValue(numeric) : String(tickValue);
      },
    },
  };

  return {
    type,
    data: {
      labels: [...labels],
      datasets: chartDatasets,
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      indexAxis: isHorizontal ? "y" : "x",
      interaction: {
        mode: "nearest",
        intersect: type === "bar",
      },
      onClick: interactive ? onClick : undefined,
      onHover: interactive ? onHover : undefined,
      plugins: {
        legend: {
          display: legendVisible,
          position: "top",
          align: "start",
          labels: {
            color: theme.foreground,
            boxWidth: 10,
            boxHeight: 10,
            padding: 12,
            usePointStyle: true,
            pointStyle: type === "line" ? "line" : "rectRounded",
            font: {
              family: theme.sansFont,
              size: 11,
            },
          },
        },
        tooltip: {
          enabled: true,
          backgroundColor: theme.surface,
          titleColor: theme.foreground,
          bodyColor: theme.foreground,
          borderColor: theme.border,
          borderWidth: 1,
          cornerRadius: 4,
          padding: 8,
          boxWidth: 8,
          boxHeight: 8,
          boxPadding: 4,
          usePointStyle: true,
          titleFont: {
            family: theme.sansFont,
            size: 11.5,
            weight: 600,
          },
          bodyFont: {
            family: theme.monoFont,
            size: 11,
          },
          callbacks: {
            label: (ctx: TooltipItem<ChartType>) => {
              const rawVal = isHorizontal ? ctx.parsed.x : ctx.parsed.y;
              const formatted =
                typeof rawVal === "number" && Number.isFinite(rawVal) ? formatValue(rawVal) : "—";
              const name = ctx.dataset.label;
              return name ? `${name}: ${formatted}` : formatted;
            },
          },
        },
      },
      scales: isHorizontal
        ? {
            x: valueScale,
            y: categoryScale,
          }
        : {
            x: categoryScale,
            y: valueScale,
          },
    },
  };
}

/**
 * Lazy-loaded, theme-aware Chart.js `<Chart />` for Magnesium dashboards and analytics widgets.
 * Adapts automatically to Light, Dark, and custom plugin themes (such as `theme-dracula`) via
 * live CSS custom properties and `MutationObserver`.
 */
export function Chart({
  type,
  stacked = false,
  labels,
  datasets,
  height = 220,
  formatValue,
  onItemClick,
  ariaLabel,
  className,
  showLegend,
  emptyText = "No data in window.",
  indexAxis = "x",
}: ChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const chartRef = useRef<ChartJS | null>(null);
  const chartKeyRef = useRef<string | null>(null);

  const onItemClickRef = useRef(onItemClick);
  onItemClickRef.current = onItemClick;

  const labelsRef = useRef(labels);
  labelsRef.current = labels;

  const datasetsRef = useRef(datasets);
  datasetsRef.current = datasets;

  const [theme, setTheme] = useState<ChartTheme>(() => resolveChartTheme());

  const safeHeight = Math.max(80, Math.round(height));
  const isEmpty = labels.length === 0 || datasets.length === 0;
  const interactive = Boolean(onItemClick);

  useEffect(() => {
    const syncTheme = () => {
      const next = resolveChartTheme(containerRef.current);
      setTheme((prev) => (themesEqual(prev, next) ? prev : next));
    };
    syncTheme();
    return observeChartTheme(syncTheme);
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (isEmpty || !canvas) {
      if (chartRef.current) {
        chartRef.current.destroy();
        chartRef.current = null;
        chartKeyRef.current = null;
      }
      return;
    }

    ensureChartRegistered();

    const style =
      typeof window !== "undefined" && typeof window.getComputedStyle === "function"
        ? window.getComputedStyle(containerRef.current ?? canvas)
        : null;

    const handleClick = (event: ChartEvent, elements: ActiveElement[], chart: ChartJS) => {
      const cb = onItemClickRef.current;
      if (!cb) return;
      let hit = elements[0];
      if (!hit && event.native) {
        const nearest = chart.getElementsAtEventForMode(
          event.native,
          "nearest",
          { intersect: type === "bar" },
          true,
        );
        hit = nearest[0];
      }
      if (!hit) return;
      const payload = buildClickPayload(
        labelsRef.current,
        datasetsRef.current,
        hit.datasetIndex,
        hit.index,
      );
      if (payload) cb(payload);
    };

    const handleHover = (_event: ChartEvent, elements: ActiveElement[], chart: ChartJS) => {
      if (!chart.canvas) return;
      chart.canvas.style.cursor =
        onItemClickRef.current && elements.length > 0 ? "pointer" : "default";
    };

    const config = buildChartConfig({
      type,
      stacked,
      labels,
      datasets,
      theme,
      style,
      formatValue: formatValue ?? defaultFormatChartValue,
      showLegend,
      indexAxis,
      interactive,
      onClick: handleClick,
      onHover: handleHover,
    });

    const chartKey = `${type}:${indexAxis}`;
    const existing = chartRef.current;
    if (existing && chartKeyRef.current === chartKey && existing.canvas === canvas) {
      existing.data = config.data;
      existing.options = config.options ?? {};
      existing.update("none");
      if (!interactive) canvas.style.cursor = "";
      return;
    }

    if (existing) {
      existing.destroy();
      chartRef.current = null;
      chartKeyRef.current = null;
    }
    ChartJS.getChart(canvas)?.destroy();

    chartRef.current = new ChartJS(canvas, config);
    chartKeyRef.current = chartKey;
    if (!interactive) canvas.style.cursor = "";
  }, [
    type,
    stacked,
    labels,
    datasets,
    theme,
    formatValue,
    showLegend,
    indexAxis,
    interactive,
    isEmpty,
  ]);

  useEffect(() => {
    return () => {
      if (chartRef.current) {
        chartRef.current.destroy();
        chartRef.current = null;
        chartKeyRef.current = null;
      }
    };
  }, []);

  if (isEmpty) {
    return (
      <div
        ref={containerRef}
        style={{ height: `${safeHeight}px` }}
        className={cn(
          "flex w-full min-w-0 items-center justify-center rounded-sm border border-dashed text-xs text-quiet",
          className,
        )}
        role="img"
        aria-label={ariaLabel ?? emptyText}
      >
        {emptyText}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      style={{ height: `${safeHeight}px` }}
      className={cn("relative w-full min-w-0 overflow-hidden", className)}
    >
      <canvas
        ref={canvasRef}
        role="img"
        aria-label={
          ariaLabel ??
          `${stacked ? "Stacked " : ""}${type} chart across ${labels.length} ${labels.length === 1 ? "point" : "points"}`
        }
        className="block h-full w-full"
      />
    </div>
  );
}
