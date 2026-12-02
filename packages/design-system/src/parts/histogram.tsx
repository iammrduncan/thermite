import { type KeyboardEvent, useState } from "react";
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
  height?: number;
  caption?: string;
  className?: string;
}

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

function bucketParts(b: HistogramBucket) {
  const good = Math.max(0, b.good ?? 0);
  const working = Math.max(0, b.working ?? 0);
  const needs = Math.max(0, b.needs ?? 0);
  const wrong = Math.max(0, b.wrong ?? 0);
  const typed = good + working + needs + wrong;
  const total = Math.max(b.total, typed, 0);
  const neutral = Math.max(0, total - typed);
  return { total, neutral, working, good, needs, wrong };
}

/**
 * Interactive stacked SVG histogram for Explorer timelines: semantic stacked bars, flame outline
 * on the selected bucket, click-to-slice/unslice, and readable start/mid/end axis labels.
 */
export function Histogram({
  buckets,
  selectedIndex = null,
  onSelect,
  height = 68,
  caption,
  className,
}: HistogramProps) {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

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

  const W = 720;
  const H = Math.max(48, height);
  const padL = 4;
  const padR = 4;
  const padT = 5;
  const padB = 3;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const colW = plotW / buckets.length;
  const barW = Math.max(4, Math.min(28, colW - Math.min(5, colW * 0.22)));

  const hasSelection =
    selectedIndex !== null && selectedIndex >= 0 && selectedIndex < buckets.length;
  const activeIdx = hoveredIndex ?? (hasSelection ? selectedIndex : null);
  const activeBucket = activeIdx !== null ? buckets[activeIdx] : undefined;
  const activeCounts = activeIdx !== null ? parsed[activeIdx] : undefined;

  const gridTicks = [0, yMid, maxTotal];
  const xLabelIdxs = axisIndices(buckets.length);

  const toggle = (index: number) => {
    if (!onSelect) return;
    onSelect(selectedIndex === index ? null : index);
  };

  const handleKey = (index: number) => (event: KeyboardEvent<SVGGElement>) => {
    if (!onSelect) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onSelect(null);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggle(index);
    }
  };

  return (
    <div className={cn("bg-card px-3.5 py-2", className)}>
      {(caption || activeBucket) && (
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-quiet">
          <div className="flex min-w-0 items-center gap-2">
            {caption && <span className="font-semibold text-foreground">{caption}</span>}
            {!activeBucket && onSelect && <span>Click any bar to slice time window</span>}
          </div>
          {activeBucket && activeCounts && (
            <span className="flex flex-none items-center gap-2 font-mono text-[11px] tabular-nums">
              <span className="text-foreground">{activeBucket.label}</span>
              <span>{activeCounts.total} total</span>
              {activeCounts.good > 0 && <span className="text-good">{activeCounts.good} ok</span>}
              {activeCounts.working > 0 && (
                <span className="text-working">{activeCounts.working} active</span>
              )}
              {activeCounts.needs > 0 && (
                <span className="text-needs">{activeCounts.needs} held</span>
              )}
              {activeCounts.wrong > 0 && (
                <span className="text-wrong">{activeCounts.wrong} err</span>
              )}
            </span>
          )}
        </div>
      )}

      <div className="flex items-stretch gap-1.5">
        <div className="flex w-6 flex-none flex-col justify-between py-0.5 text-right font-mono text-[10px] text-quiet tabular-nums select-none">
          <span>{maxTotal}</span>
          <span>{yMid}</span>
          <span>0</span>
        </div>

        <svg
          role="img"
          aria-label={caption ?? `Stacked histogram across ${buckets.length} buckets`}
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          style={{ height: `${H}px` }}
          className="block min-w-0 flex-1"
          onMouseLeave={() => setHoveredIndex(null)}
        >
          {gridTicks.map((tick) => {
            const y = padT + plotH - (tick / maxTotal) * plotH;
            return (
              <line
                key={tick}
                x1={0}
                x2={W}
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
            const colX = padL + idx * colW;
            const barX = colX + (colW - barW) / 2;
            const isSelected = hasSelection && selectedIndex === idx;
            const isHovered = hoveredIndex === idx;
            const barOpacity = hasSelection && !isSelected ? 0.34 : 1;

            const nonZero = STACK_FILLS.filter((s) => counts[s.key] > 0);
            const rawHeights = nonZero.map((s) => Math.max(2, (counts[s.key] / maxTotal) * plotH));
            const sumH = rawHeights.reduce((a, b) => a + b, 0);
            const scale = sumH > plotH ? plotH / sumH : 1;

            let curY = padT + plotH;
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
                  y={padT}
                  width={colW}
                  height={plotH}
                  fill={
                    isSelected
                      ? "var(--brand-accent-tint)"
                      : isHovered
                        ? "var(--muted)"
                        : "transparent"
                  }
                  opacity={isSelected ? 1 : isHovered ? 0.75 : 1}
                />
                {rects}
                {isSelected && (
                  <rect
                    x={colX + 0.5}
                    y={padT}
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

            if (onSelect) {
              return (
                // biome-ignore lint/a11y/useSemanticElements: SVG <g> cannot use an HTML <button> inside <svg>
                <g
                  // biome-ignore lint/suspicious/noArrayIndexKey: buckets are ordered time slots
                  key={`${idx}-${bucket.label}`}
                  role="button"
                  tabIndex={0}
                  aria-label={`${bucket.label}: ${counts.total} events`}
                  aria-pressed={isSelected}
                  onClick={() => toggle(idx)}
                  onKeyDown={handleKey(idx)}
                  onMouseEnter={() => setHoveredIndex(idx)}
                  className="cursor-pointer outline-none"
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
