import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from "react";
import { cn } from "../lib/utils.ts";

/** One time bucket in an Explorer stacked `Histogram`. */
export interface HistogramBucket {
  label: string;
  total: number;
  good?: number;
  working?: number;
  needs?: number;
  wrong?: number;
}

export interface HistogramProps {
  buckets: readonly HistogramBucket[];
  selectedIndex?: number | null;
  onSelect?: (index: number | null) => void;
  selectedRange?: readonly [number, number] | null;
  onSelectRange?: (range: [number, number] | null) => void;
  height?: number;
  caption?: string;
  className?: string;
}

interface BucketCounts {
  total: number;
  neutral: number;
  working: number;
  good: number;
  needs: number;
  wrong: number;
}

interface DragState {
  pointerId: number;
  startX: number;
  startIdx: number;
  curIdx: number;
  dragged: boolean;
}

const HISTOGRAM_W = 720;
const PAD_L = 4;
const PAD_R = 4;
const PAD_T = 5;
const PAD_B = 3;
const PLOT_W = HISTOGRAM_W - PAD_L - PAD_R;
const DRAG_THRESHOLD_PX = 4;

const STACK_FILLS = [
  { key: "neutral", fill: "var(--idle-bar)" },
  { key: "working", fill: "var(--working)" },
  { key: "good", fill: "var(--good)" },
  { key: "needs", fill: "var(--needs)" },
  { key: "wrong", fill: "var(--wrong)" },
] as const;

function axisIndices(length: number): number[] {
  if (length <= 0) return [];
  if (length <= 3) return Array.from({ length }, (_, i) => i);
  if (length === 4) return [0, 1, 2, 3];
  return [
    0,
    Math.floor((length - 1) * 0.25),
    Math.floor((length - 1) * 0.5),
    Math.floor((length - 1) * 0.75),
    length - 1,
  ];
}

function bucketParts(b: HistogramBucket): BucketCounts {
  const good = Math.max(0, b.good ?? 0);
  const working = Math.max(0, b.working ?? 0);
  const needs = Math.max(0, b.needs ?? 0);
  const wrong = Math.max(0, b.wrong ?? 0);
  const typed = good + working + needs + wrong;
  const total = Math.max(b.total, typed, 0);
  const neutral = Math.max(0, total - typed);
  return { total, neutral, working, good, needs, wrong };
}

function normalizeRange(
  range: readonly [number, number] | null | undefined,
  length: number,
): [number, number] | null {
  if (!range || length <= 0) return null;
  const a = Math.trunc(range[0]);
  const b = Math.trunc(range[1]);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  const lo = Math.max(0, Math.min(length - 1, Math.min(a, b)));
  const hi = Math.max(0, Math.min(length - 1, Math.max(a, b)));
  return [lo, hi];
}

function sumBucketRange(parsed: readonly BucketCounts[], lo: number, hi: number): BucketCounts {
  let total = 0;
  let neutral = 0;
  let working = 0;
  let good = 0;
  let needs = 0;
  let wrong = 0;
  for (let i = lo; i <= hi; i++) {
    const p = parsed[i];
    if (!p) continue;
    total += p.total;
    neutral += p.neutral;
    working += p.working;
    good += p.good;
    needs += p.needs;
    wrong += p.wrong;
  }
  return { total, neutral, working, good, needs, wrong };
}

function releaseCaptureSafe(svg: SVGSVGElement | null, pointerId: number): void {
  if (!svg) return;
  try {
    if (svg.hasPointerCapture?.(pointerId)) {
      svg.releasePointerCapture(pointerId);
    }
  } catch {
    // Synthetic pointer events may not hold an active OS pointer capture.
  }
}

/**
 * Interactive stacked SVG histogram for Explorer timelines: semantic stacked bars, click or
 * pointer-drag brush slicing across bucket ranges, keyboard controls, and readable axis labels.
 */
export function Histogram({
  buckets,
  selectedIndex = null,
  onSelect,
  selectedRange,
  onSelectRange,
  height = 68,
  caption,
  className,
}: HistogramProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const suppressClickRef = useRef(false);
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [pointerActive, setPointerActive] = useState(false);
  const [dragRange, setDragRange] = useState<[number, number] | null>(null);

  useEffect(() => {
    if (!pointerActive) return;
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const active = dragRef.current;
      if (!active) return;
      event.preventDefault();
      releaseCaptureSafe(svgRef.current, active.pointerId);
      dragRef.current = null;
      suppressClickRef.current = true;
      setPointerActive(false);
      setDragRange(null);
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [pointerActive]);

  if (buckets.length === 0) {
    return (
      <div className={cn("bg-card px-3.5 py-3 text-xs text-quiet", className)}>
        {caption ? `${caption} — no events in window.` : "No events in window."}
      </div>
    );
  }

  const parsed = buckets.map(bucketParts);
  const maxTotal = Math.max(1, ...parsed.map((p) => p.total));
  const yMid = Math.ceil(maxTotal / 2);

  const H = Math.max(48, height);
  const plotH = H - PAD_T - PAD_B;
  const colW = PLOT_W / buckets.length;
  const barW = Math.max(4, Math.min(28, colW - Math.min(5, colW * 0.22)));

  const canDrag = Boolean(onSelectRange);
  const isInteractive = Boolean(onSelectRange || onSelect);

  const committedRange: [number, number] | null =
    selectedRange !== undefined
      ? normalizeRange(selectedRange, buckets.length)
      : selectedIndex !== null && selectedIndex >= 0 && selectedIndex < buckets.length
        ? [selectedIndex, selectedIndex]
        : null;

  const displayRange = dragRange ?? committedRange;
  const hasDisplayRange = displayRange !== null;
  const isOverlayRange =
    displayRange !== null && (dragRange !== null || displayRange[1] > displayRange[0]);
  const isSingleCommitted =
    displayRange !== null && dragRange === null && displayRange[0] === displayRange[1];

  const readoutRange: [number, number] | null =
    dragRange ?? (hoveredIndex !== null ? [hoveredIndex, hoveredIndex] : committedRange);
  const readout = readoutRange
    ? (() => {
        const [lo, hi] = readoutRange;
        const startLabel = buckets[lo]?.label ?? "";
        const endLabel = buckets[hi]?.label ?? "";
        return {
          label: lo === hi ? startLabel : `${startLabel}–${endLabel}`,
          counts: sumBucketRange(parsed, lo, hi),
        };
      })()
    : null;

  const gridTicks = maxTotal <= 1 ? [0, maxTotal] : [0, yMid, maxTotal];
  const xLabelIdxs = axisIndices(buckets.length);

  const indexFromClientX = (clientX: number): number => {
    const svg = svgRef.current;
    if (!svg || buckets.length <= 1) return 0;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    const svgX = ((clientX - rect.left) / rect.width) * HISTOGRAM_W;
    const plotX = svgX - PAD_L;
    const raw = Math.floor((plotX / PLOT_W) * buckets.length);
    return Math.max(0, Math.min(buckets.length - 1, raw));
  };

  const clearSelection = () => {
    if (onSelectRange) {
      onSelectRange(null);
    } else if (onSelect) {
      onSelect(null);
    }
  };

  const toggleSingle = (index: number) => {
    if (onSelectRange) {
      if (committedRange && committedRange[0] === index && committedRange[1] === index) {
        onSelectRange(null);
      } else {
        onSelectRange([index, index]);
      }
    } else if (onSelect) {
      onSelect(selectedIndex === index ? null : index);
    }
  };

  const handlePointerDown = (event: PointerEvent<SVGSVGElement>) => {
    if (!isInteractive || event.button !== 0) return;
    suppressClickRef.current = false;
    const startIdx = indexFromClientX(event.clientX);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startIdx,
      curIdx: startIdx,
      dragged: false,
    };
    setPointerActive(true);
    setHoveredIndex(null);
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Synthetic pointer events may not hold an active OS pointer capture.
    }
  };

  const handlePointerMove = (event: PointerEvent<SVGSVGElement>) => {
    const curIdx = indexFromClientX(event.clientX);
    const active = dragRef.current;
    if (active && active.pointerId === event.pointerId) {
      if (!canDrag) return;
      const movedEnough =
        active.dragged ||
        Math.abs(event.clientX - active.startX) >= DRAG_THRESHOLD_PX ||
        curIdx !== active.startIdx;
      if (movedEnough) {
        active.dragged = true;
        active.curIdx = curIdx;
        const lo = Math.min(active.startIdx, curIdx);
        const hi = Math.max(active.startIdx, curIdx);
        setDragRange((prev) => (prev && prev[0] === lo && prev[1] === hi ? prev : [lo, hi]));
      }
      return;
    }
    if (isInteractive) {
      setHoveredIndex((prev) => (prev === curIdx ? prev : curIdx));
    }
  };

  const finishPointer = (event: PointerEvent<SVGSVGElement>, commit: boolean) => {
    const active = dragRef.current;
    if (!active) {
      if (suppressClickRef.current) {
        globalThis.setTimeout(() => {
          suppressClickRef.current = false;
        }, 0);
      }
      return;
    }
    if (active.pointerId !== event.pointerId) return;
    releaseCaptureSafe(event.currentTarget, event.pointerId);
    dragRef.current = null;
    setPointerActive(false);
    setDragRange(null);

    if (!commit) return;

    suppressClickRef.current = true;
    globalThis.setTimeout(() => {
      suppressClickRef.current = false;
    }, 0);

    const endIdx = canDrag ? indexFromClientX(event.clientX) : active.startIdx;
    const lo = Math.min(active.startIdx, endIdx);
    const hi = Math.max(active.startIdx, endIdx);
    const isRangeDrag = canDrag && (active.dragged || lo !== hi);

    if (isRangeDrag) {
      onSelectRange?.([lo, hi]);
    } else {
      toggleSingle(active.startIdx);
    }
  };

  const handlePointerLeave = () => {
    if (!dragRef.current) {
      setHoveredIndex(null);
    }
  };

  const handleBarClick = (index: number) => () => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    toggleSingle(index);
  };

  const handleKey = (index: number) => (event: KeyboardEvent<SVGGElement>) => {
    if (!isInteractive) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (dragRef.current) {
        releaseCaptureSafe(svgRef.current, dragRef.current.pointerId);
        dragRef.current = null;
        suppressClickRef.current = true;
        setPointerActive(false);
        setDragRange(null);
      } else {
        clearSelection();
      }
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggleSingle(index);
    }
  };

  const emptyHint = onSelectRange
    ? "Click or drag bars to slice time window"
    : "Click any bar to slice time window";

  return (
    <div className={cn("bg-card px-3.5 py-2", className)}>
      {(caption || readout || isInteractive) && (
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-quiet">
          <div className="flex min-w-0 items-center gap-2">
            {caption && <span className="font-semibold text-foreground">{caption}</span>}
            {!readout && isInteractive && <span>{emptyHint}</span>}
          </div>
          {readout && (
            <span className="flex flex-none items-center gap-2 font-mono text-[11px] tabular-nums">
              <span className="text-foreground">{readout.label}</span>
              <span>{readout.counts.total} total</span>
              {readout.counts.good > 0 && (
                <span className="text-good">{readout.counts.good} ok</span>
              )}
              {readout.counts.working > 0 && (
                <span className="text-working">{readout.counts.working} active</span>
              )}
              {readout.counts.needs > 0 && (
                <span className="text-needs">{readout.counts.needs} held</span>
              )}
              {readout.counts.wrong > 0 && (
                <span className="text-wrong">{readout.counts.wrong} err</span>
              )}
            </span>
          )}
        </div>
      )}

      <div className="flex items-stretch gap-1.5">
        <div className="flex w-6 flex-none flex-col justify-between py-0.5 text-right font-mono text-[10px] text-quiet tabular-nums select-none">
          <span>{maxTotal}</span>
          {maxTotal > 1 ? <span>{yMid}</span> : null}
          <span>0</span>
        </div>

        <svg
          ref={svgRef}
          role="img"
          aria-label={caption ?? `Stacked histogram across ${buckets.length} buckets`}
          viewBox={`0 0 ${HISTOGRAM_W} ${H}`}
          preserveAspectRatio="none"
          style={{ height: `${H}px` }}
          className={cn(
            "block min-w-0 flex-1 select-none touch-none",
            canDrag && "cursor-crosshair",
          )}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={(event) => finishPointer(event, true)}
          onPointerCancel={(event) => finishPointer(event, false)}
          onPointerLeave={handlePointerLeave}
        >
          {gridTicks.map((tick) => {
            const y = PAD_T + plotH - (tick / maxTotal) * plotH;
            return (
              <line
                key={tick}
                x1={0}
                x2={HISTOGRAM_W}
                y1={y}
                y2={y}
                stroke="var(--grid)"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
              />
            );
          })}

          {buckets.map((bucket, idx) => {
            const counts = parsed[idx];
            if (!counts) return null;
            const colX = PAD_L + idx * colW;
            const barX = colX + (colW - barW) / 2;
            const isSelected =
              displayRange !== null && idx >= displayRange[0] && idx <= displayRange[1];
            const isSingleBar = isSingleCommitted && isSelected;
            const isHovered = !dragRange && hoveredIndex === idx;
            const barOpacity = hasDisplayRange && !isSelected ? 0.34 : 1;

            const nonZero = STACK_FILLS.filter((s) => counts[s.key] > 0);
            const rawHeights = nonZero.map((s) => Math.max(2, (counts[s.key] / maxTotal) * plotH));
            const sumH = rawHeights.reduce((a, b) => a + b, 0);
            const scale = sumH > plotH ? plotH / sumH : 1;

            let curY = PAD_T + plotH;
            const rects = nonZero.map((seg, segIdx) => {
              const segH = (rawHeights[segIdx] ?? 0) * scale;
              curY -= segH;
              return (
                <rect
                  key={seg.key}
                  x={barX}
                  y={curY}
                  width={barW}
                  height={segH}
                  fill={seg.fill}
                  opacity={barOpacity}
                />
              );
            });

            const inner = (
              <>
                <title>{`${bucket.label}: ${counts.total}`}</title>
                <rect
                  x={colX}
                  y={PAD_T}
                  width={colW}
                  height={plotH}
                  fill={
                    isSingleBar
                      ? "var(--brand-accent-tint)"
                      : isHovered
                        ? "var(--muted)"
                        : "transparent"
                  }
                  opacity={isSingleBar ? 1 : isHovered ? 0.75 : 1}
                />
                {rects}
                {isSingleBar && (
                  <rect
                    x={colX + 0.5}
                    y={PAD_T}
                    width={Math.max(1, colW - 1)}
                    height={plotH}
                    fill="none"
                    stroke="var(--brand-accent)"
                    strokeWidth={1.5}
                    vectorEffect="non-scaling-stroke"
                  />
                )}
              </>
            );

            if (isInteractive) {
              return (
                // biome-ignore lint/a11y/useSemanticElements: SVG <g> cannot use an HTML <button> inside <svg>
                <g
                  // biome-ignore lint/suspicious/noArrayIndexKey: buckets are ordered time slots
                  key={`${idx}-${bucket.label}`}
                  role="button"
                  tabIndex={0}
                  aria-label={`${bucket.label}: ${counts.total} events`}
                  aria-pressed={isSelected}
                  onClick={handleBarClick(idx)}
                  onKeyDown={handleKey(idx)}
                  className={cn(canDrag ? "cursor-crosshair" : "cursor-pointer", "outline-none")}
                >
                  {inner}
                </g>
              );
            }

            return (
              <g
                // biome-ignore lint/suspicious/noArrayIndexKey: buckets are ordered time slots
                key={`${idx}-${bucket.label}`}
              >
                {inner}
              </g>
            );
          })}

          {isOverlayRange &&
            displayRange &&
            (() => {
              const [lo, hi] = displayRange;
              const selX = PAD_L + lo * colW;
              const selW = (hi - lo + 1) * colW;
              return (
                <g className="pointer-events-none" data-brush-selection={`${lo}-${hi}`}>
                  <rect
                    x={selX}
                    y={PAD_T}
                    width={selW}
                    height={plotH}
                    fill="var(--primary)"
                    fillOpacity={0.14}
                  />
                  <line
                    x1={selX}
                    x2={selX}
                    y1={PAD_T}
                    y2={PAD_T + plotH}
                    stroke="var(--primary)"
                    strokeOpacity={0.55}
                    strokeWidth={1.5}
                    vectorEffect="non-scaling-stroke"
                  />
                  <line
                    x1={selX + selW}
                    x2={selX + selW}
                    y1={PAD_T}
                    y2={PAD_T + plotH}
                    stroke="var(--primary)"
                    strokeOpacity={0.55}
                    strokeWidth={1.5}
                    vectorEffect="non-scaling-stroke"
                  />
                </g>
              );
            })()}
        </svg>
      </div>

      <div className="flex justify-between pt-1 pr-1 pl-7 font-mono text-[10px] text-quiet tabular-nums">
        {xLabelIdxs.map((idx) => (
          <span key={idx}>{buckets[idx]?.label ?? ""}</span>
        ))}
      </div>
    </div>
  );
}
