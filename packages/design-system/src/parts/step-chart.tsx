import {
  type KeyboardEvent,
  memo,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "../lib/utils.ts";
import { type Tone, toneText } from "./tone.ts";

const STEP_CHART_DECIMATION_THRESHOLD = 250;

/** Status of one attempt point on a `StepChart`. */
export type StepChartStatus = "promoted" | "held" | "running" | "neutral" | "regressed" | "invalid";

/** One measured attempt plotted on a `StepChart`. */
export interface StepChartPoint {
  id: string;
  seq: number;
  label: string;
  value: number;
  status: StepChartStatus;
}

export interface StepChartProps {
  title: string;
  headline: ReactNode;
  delta?: ReactNode;
  deltaTone?: Tone;
  hint?: string;
  baseline?: number;
  unit?: string;
  direction?: "min" | "max";
  points: readonly StepChartPoint[];
  selectedId?: string;
  onSelect?: (id: string) => void;
  emptyText?: string;
  height?: number;
  className?: string;
}

function formatTick(v: number): string {
  if (!Number.isFinite(v)) return "";
  const abs = Math.abs(v);
  if (abs >= 100) return Math.round(v).toLocaleString();
  if (Number.isInteger(v)) return v.toLocaleString();
  if (abs >= 10) return Number(v.toFixed(1)).toLocaleString();
  return Number(v.toFixed(2)).toLocaleString();
}

function buildLinearTicks(min: number, max: number, count: number): number[] {
  if (count <= 1 || max <= min) return [min];
  const step = (max - min) / (count - 1);
  return Array.from({ length: count }, (_, i) => min + i * step);
}

function buildSeqTicks(minSeq: number, maxSeq: number, targetCount = 4): number[] {
  const span = Math.max(1, maxSeq - minSeq);
  const rawStep = span / Math.max(2, targetCount);
  const step =
    rawStep <= 1
      ? 1
      : rawStep <= 2
        ? 2
        : rawStep <= 5
          ? 5
          : rawStep <= 10
            ? 10
            : Math.ceil(rawStep / 5) * 5;
  const ticks: number[] = [minSeq];
  for (let v = Math.ceil((minSeq + 1) / step) * step; v <= maxSeq; v += step) {
    if (v !== minSeq) ticks.push(v);
  }
  const last = ticks[ticks.length - 1];
  if (last !== undefined && maxSeq - last >= step * 0.65) ticks.push(maxSeq);
  return ticks;
}

function annotationFill(status: StepChartStatus): string {
  switch (status) {
    case "promoted":
      return "var(--good)";
    case "held":
      return "var(--needs)";
    case "running":
      return "var(--working)";
    case "invalid":
      return "var(--wrong)";
    default:
      return "var(--foreground)";
  }
}

/**
 * Interactive performance step chart matching the Run Workbench canvas card: champion frontier
 * step-line with subtle green area fill, dashed baseline, status-coded clickable markers, and an
 * inline annotation next to the selected attempt.
 */
export const StepChart = memo(function StepChart({
  title,
  headline,
  delta,
  deltaTone = "good",
  hint,
  baseline,
  unit,
  direction = "max",
  points,
  selectedId,
  onSelect,
  emptyText = "No measured attempts yet.",
  height = 180,
  className,
}: StepChartProps) {
  const effectiveHint = hint ?? (onSelect ? "Click a point to load diff" : undefined);
  const validPoints = useMemo(
    () =>
      points
        .filter((p) => Number.isFinite(p.value) && Number.isFinite(p.seq))
        .slice()
        .sort((a, b) => a.seq - b.seq),
    [points],
  );

  const hasBaseline = baseline !== undefined && Number.isFinite(baseline);
  const hasPoints = validPoints.length > 0;

  const boxRef = useRef<HTMLDivElement | null>(null);
  const [measuredW, setMeasuredW] = useState(680);

  useEffect(() => {
    if (!hasPoints) return;
    const el = boxRef.current;
    if (!el) return;
    const updateWidth = (rawWidth: number) => {
      if (!Number.isFinite(rawWidth) || rawWidth <= 0) return;
      const next = Math.round(rawWidth);
      setMeasuredW((prev) => (prev === next ? prev : next));
    };
    updateWidth(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      updateWidth(entry?.contentRect.width ?? el.getBoundingClientRect().width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasPoints]);

  const orderedPoints = useMemo(() => {
    if (validPoints.length === 0) return [];
    let rendered: readonly StepChartPoint[] = validPoints;
    if (validPoints.length > STEP_CHART_DECIMATION_THRESHOLD) {
      const important: StepChartPoint[] = [];
      const background: StepChartPoint[] = [];
      for (const p of validPoints) {
        if (
          p.id === selectedId ||
          p.status === "promoted" ||
          p.status === "held" ||
          p.status === "running" ||
          p.status === "invalid"
        ) {
          important.push(p);
        } else {
          background.push(p);
        }
      }
      const bgBudget = Math.max(40, STEP_CHART_DECIMATION_THRESHOLD - important.length);
      if (background.length > bgBudget) {
        const stride = Math.ceil(background.length / bgBudget);
        const sampled: StepChartPoint[] = [];
        for (let i = 0; i < background.length; i += stride) {
          const item = background[i];
          if (item) sampled.push(item);
        }
        const lastBg = background[background.length - 1];
        if (lastBg && sampled[sampled.length - 1] !== lastBg) sampled.push(lastBg);
        rendered = [...sampled, ...important];
      } else {
        rendered = [...background, ...important];
      }
    }
    const zOrder = (p: StepChartPoint) => {
      if (p.id === selectedId) return 4;
      if (p.status === "held" || p.status === "running") return 3;
      if (p.status === "promoted") return 2;
      return 1;
    };
    return rendered.slice().sort((a, b) => zOrder(a) - zOrder(b));
  }, [validPoints, selectedId]);

  if (!hasPoints) {
    return (
      <section className={cn("rounded-md border bg-card p-4", className)} aria-label={title}>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[12.5px] font-medium text-quiet">{title}</div>
            <div className="mt-0.5 flex flex-wrap items-baseline gap-2.5">
              <span className="text-[21px] font-semibold tracking-tight text-foreground tabular-nums">
                {headline}
              </span>
              {delta !== undefined && delta !== null && (
                <span
                  className={cn("text-[13.5px] font-semibold tabular-nums", toneText[deltaTone])}
                >
                  {delta}
                </span>
              )}
            </div>
          </div>
          {effectiveHint && <span className="text-xs text-quiet">{effectiveHint}</span>}
        </div>
        <div className="mt-3 flex h-[132px] items-center justify-center rounded-sm border border-dashed text-xs text-quiet">
          {emptyText}
        </div>
      </section>
    );
  }

  const W = Math.max(320, Math.round(measuredW));
  const H = Math.max(120, height);
  const pad = { l: 56, r: 20, t: 16, b: 26 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;

  let rawMinY = hasBaseline ? baseline : (validPoints[0]?.value ?? 0);
  let rawMaxY = rawMinY;
  for (const pt of validPoints) {
    const val = pt.value;
    if (val < rawMinY) rawMinY = val;
    if (val > rawMaxY) rawMaxY = val;
  }
  const ySpan = rawMaxY - rawMinY || Math.max(Math.abs(rawMaxY) * 0.1, 1);
  const minY = rawMinY - ySpan * 0.14;
  const maxY = rawMaxY + ySpan * 0.16;

  const firstSeq = validPoints[0]?.seq ?? 0;
  const lastSeq = validPoints[validPoints.length - 1]?.seq ?? 1;
  const minSeq = hasBaseline && firstSeq > 0 && firstSeq <= 10 ? 0 : Math.min(0, firstSeq);
  const maxSeq = Math.max(lastSeq, minSeq + 1);
  const xMax = maxSeq + Math.max(1, (maxSeq - minSeq) * 0.04);

  const sx = (seq: number) => pad.l + ((seq - minSeq) / Math.max(1e-6, xMax - minSeq)) * plotW;
  const sy = (val: number) => H - pad.b - ((val - minY) / Math.max(1e-6, maxY - minY)) * plotH;

  const promoted = validPoints.filter((p) => p.status === "promoted");
  const bottomY = H - pad.b;

  let stepPath = "";
  let areaPath = "";
  if (promoted.length > 0 || hasBaseline) {
    const startX = hasBaseline ? sx(minSeq) : sx(promoted[0]?.seq ?? minSeq);
    const startY = hasBaseline ? sy(baseline) : sy(promoted[0]?.value ?? rawMinY);
    const pieces = [`M${startX.toFixed(1)},${startY.toFixed(1)}`];
    for (const champ of promoted) {
      pieces.push(`H${sx(champ.seq).toFixed(1)}`, `V${sy(champ.value).toFixed(1)}`);
    }
    const endX = sx(maxSeq);
    pieces.push(`H${endX.toFixed(1)}`);
    stepPath = pieces.join(" ");
    const areaAnchorY = direction === "min" && hasBaseline ? sy(baseline) : bottomY;
    areaPath = `${stepPath} V${areaAnchorY.toFixed(1)} H${startX.toFixed(1)} Z`;
  }

  const baselineY = hasBaseline ? sy(baseline) : null;
  const rawYTicks = buildLinearTicks(rawMinY, rawMaxY, 4);
  const yTicks = rawYTicks.filter((t) => baselineY === null || Math.abs(sy(t) - baselineY) > 16);
  const xTicks = buildSeqTicks(minSeq, maxSeq, Math.max(4, Math.min(10, Math.floor(plotW / 120))));

  const selectedPoint =
    selectedId !== undefined ? validPoints.find((p) => p.id === selectedId) : undefined;

  const handleKey = (id: string) => (event: KeyboardEvent<SVGGElement>) => {
    if (!onSelect) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onSelect(id);
    }
  };

  const unitSuffix = unit ? ` ${unit}` : "";

  return (
    <section className={cn("rounded-md border bg-card p-4", className)} aria-label={title}>
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[12.5px] font-medium text-quiet">{title}</div>
          <div className="mt-0.5 flex flex-wrap items-baseline gap-2.5">
            <span className="text-[21px] font-semibold tracking-tight text-foreground tabular-nums">
              {headline}
            </span>
            {delta !== undefined && delta !== null && (
              <span className={cn("text-[13.5px] font-semibold tabular-nums", toneText[deltaTone])}>
                {delta}
              </span>
            )}
          </div>
        </div>
        {effectiveHint && <span className="text-xs text-quiet">{effectiveHint}</span>}
      </div>

      <div ref={boxRef} className="w-full min-w-0">
        <svg
          role="img"
          aria-label={`${title}: ${validPoints.length} measured attempts`}
          width={W}
          height={H}
          viewBox={`0 0 ${W} ${H}`}
          style={{ height: `${H}px` }}
          className="block w-full overflow-visible"
        >
          {/* Horizontal dashed gridlines + Y-axis tick labels */}
          {yTicks.map((tick) => {
            const y = sy(tick);
            return (
              <g key={tick.toFixed(4)}>
                <line
                  x1={pad.l}
                  x2={W - pad.r}
                  y1={y}
                  y2={y}
                  stroke="var(--grid)"
                  strokeDasharray="3 3"
                  strokeWidth={1}
                />
                <text
                  x={pad.l - 8}
                  y={y + 3.5}
                  textAnchor="end"
                  fill="var(--muted-foreground)"
                  fontSize={11}
                  fontFamily="var(--mono-font)"
                >
                  {formatTick(tick)}
                </text>
              </g>
            );
          })}

          {/* Dashed baseline line & label */}
          {hasBaseline && baselineY !== null && (
            <g>
              <line
                x1={pad.l}
                x2={W - pad.r}
                y1={baselineY}
                y2={baselineY}
                stroke="var(--input)"
                strokeDasharray="4 4"
                strokeWidth={1}
              />
              <text
                x={pad.l - 8}
                y={baselineY + 3.5}
                textAnchor="end"
                fill="var(--muted-foreground)"
                fontSize={11}
                fontFamily="var(--mono-font)"
              >
                {formatTick(baseline)}
              </text>
              <text
                x={W - pad.r}
                y={baselineY - 4}
                textAnchor="end"
                fill="var(--muted-foreground)"
                fontSize={10.5}
              >
                baseline
              </text>
            </g>
          )}

          {/* Champion step-line + subtle 8% green area fill */}
          {areaPath && <path d={areaPath} fill="var(--good)" fillOpacity={0.08} />}
          {stepPath && (
            <path
              d={stepPath}
              fill="none"
              stroke="var(--good)"
              strokeWidth={2}
              strokeLinejoin="round"
            />
          )}

          {/* Attempt point markers */}
          {orderedPoints.map((p) => {
            const cx = sx(p.seq);
            const cy = sy(p.value);
            const isSelected = p.id === selectedId;
            const desc = `${p.label} (#${p.seq}): ${formatTick(p.value)}${unitSuffix} · ${p.status}`;

            const marker = (() => {
              if (p.status === "promoted") {
                return (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={isSelected ? 5.5 : 4}
                    fill="var(--background)"
                    stroke={isSelected ? "var(--brand-accent)" : "var(--good)"}
                    strokeWidth={isSelected ? 2.5 : 2}
                  />
                );
              }
              if (p.status === "held") {
                return (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={isSelected ? 5.5 : 4.5}
                    fill="var(--needs-tint)"
                    stroke={isSelected ? "var(--brand-accent)" : "var(--needs)"}
                    strokeWidth={isSelected ? 2.5 : 2}
                  />
                );
              }
              if (p.status === "running") {
                return (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={isSelected ? 5.5 : 4.5}
                    fill="var(--working)"
                    stroke={isSelected ? "var(--brand-accent)" : "var(--background)"}
                    strokeWidth={isSelected ? 2.25 : 1.5}
                  />
                );
              }
              if (p.status === "invalid") {
                return (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={isSelected ? 5 : 3.25}
                    fill="var(--background)"
                    stroke={isSelected ? "var(--brand-accent)" : "var(--wrong)"}
                    strokeWidth={isSelected ? 2.25 : 1.5}
                  />
                );
              }
              return (
                <circle
                  cx={cx}
                  cy={cy}
                  r={isSelected ? 5 : 3.25}
                  fill={isSelected ? "var(--background)" : "var(--idle-mark)"}
                  fillOpacity={isSelected ? 1 : 0.78}
                  stroke={isSelected ? "var(--brand-accent)" : "none"}
                  strokeWidth={isSelected ? 2.25 : 0}
                />
              );
            })();

            const inner = (
              <>
                <title>{desc}</title>
                {isSelected && (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={8.5}
                    fill="none"
                    stroke="var(--brand-accent)"
                    strokeOpacity={0.35}
                    strokeWidth={1.5}
                  />
                )}
                {marker}
                {onSelect && <circle cx={cx} cy={cy} r={11} fill="transparent" />}
              </>
            );

            if (onSelect) {
              return (
                // biome-ignore lint/a11y/useSemanticElements: SVG <g> cannot use an HTML <button> inside <svg>
                <g
                  key={p.id}
                  role="button"
                  tabIndex={0}
                  aria-label={desc}
                  aria-pressed={isSelected}
                  onClick={() => onSelect(p.id)}
                  onKeyDown={handleKey(p.id)}
                  className="cursor-pointer outline-none focus-visible:opacity-100"
                >
                  {inner}
                </g>
              );
            }

            return <g key={p.id}>{inner}</g>;
          })}

          {/* Floating annotation label next to selected point */}
          {selectedPoint &&
            (() => {
              const px = sx(selectedPoint.seq);
              const py = sy(selectedPoint.value);
              const labelText = `${selectedPoint.label} (${formatTick(selectedPoint.value)}${unitSuffix})`;
              const estW = labelText.length * 6.8;
              const onLeft = px > pad.l + plotW * 0.52;
              const labelX = onLeft
                ? Math.max(pad.l + estW, px - 10)
                : Math.min(W - pad.r - estW, px + 10);
              const x0 = onLeft ? labelX - estW : labelX;
              const x1 = onLeft ? labelX : labelX + estW;
              const candidates = [py - 12, py + 16, py - 24, pad.t + 12, bottomY - 5];
              const overlapsPoint = (cyCand: number) =>
                orderedPoints.some((pt) => {
                  const opx = sx(pt.seq);
                  const opy = sy(pt.value);
                  return opx >= x0 - 8 && opx <= x1 + 8 && Math.abs(opy - (cyCand - 3)) < 14;
                });
              const inBounds = (cyCand: number) => cyCand >= pad.t + 10 && cyCand <= bottomY - 4;
              const labelY =
                candidates.find((c) => inBounds(c) && !overlapsPoint(c)) ??
                Math.max(pad.t + 10, Math.min(bottomY - 6, py - 12));
              return (
                <text
                  x={labelX}
                  y={labelY}
                  textAnchor={onLeft ? "end" : "start"}
                  fill={annotationFill(selectedPoint.status)}
                  stroke="var(--card)"
                  strokeWidth={3.5}
                  paintOrder="stroke"
                  fontSize={11}
                  fontWeight={600}
                  fontFamily="var(--mono-font)"
                  className="pointer-events-none select-none"
                >
                  {labelText}
                </text>
              );
            })()}

          {/* X-axis attempt sequence ticks */}
          {xTicks.map((seq) => (
            <text
              key={seq}
              x={sx(seq)}
              y={H - 7}
              textAnchor="middle"
              fill="var(--muted-foreground)"
              fontSize={11}
              fontFamily="var(--mono-font)"
            >
              {`#${seq}`}
            </text>
          ))}
        </svg>
      </div>
    </section>
  );
});
