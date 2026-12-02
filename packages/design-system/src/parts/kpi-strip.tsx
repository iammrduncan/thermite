import type { ReactNode } from "react";
import { cn } from "../lib/utils.ts";
import { type Tone, toneText } from "./tone.ts";

/**
 * Flat 0 px 4-cell hairline KPI strip: 2×2 on compact viewports, 4×1 on desktop, divided strictly
 * by 1 px hairlines with zero card chrome.
 */
export function KpiStrip({
  children,
  label = "Summary metrics",
  className,
}: {
  children: ReactNode;
  label?: string;
  className?: string;
}) {
  return (
    <section
      aria-label={label}
      className={cn(
        "grid flex-none grid-cols-2 border-b bg-background lg:grid-cols-4",
        "[&>*:nth-child(even)]:border-l [&>*:nth-child(n+3)]:border-t lg:[&>*:nth-child(n+2)]:border-l lg:[&>*:nth-child(n+3)]:border-t-0",
        className,
      )}
    >
      {children}
    </section>
  );
}

/** One metric cell inside a `KpiStrip`. */
export function KpiCell({
  label,
  value,
  delta,
  deltaTone = "none",
  sub,
  className,
}: {
  label: string;
  value: ReactNode;
  delta?: ReactNode;
  deltaTone?: Tone;
  sub?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn("flex min-w-0 flex-col gap-0.5 px-4 py-2.5 md:px-[18px] md:py-3", className)}
    >
      <span className="truncate text-[11.5px] font-medium text-quiet">{label}</span>
      <div className="flex min-w-0 items-baseline gap-1.5">
        <span className="truncate text-[15px] font-semibold tracking-tight text-foreground tabular-nums">
          {value}
        </span>
        {delta !== undefined && delta !== null && (
          <span
            className={cn(
              "flex-none text-xs font-semibold whitespace-nowrap tabular-nums",
              toneText[deltaTone],
            )}
          >
            {delta}
          </span>
        )}
      </div>
      {sub !== undefined && sub !== null && (
        <span className="truncate text-[11.5px] text-quiet tabular-nums">{sub}</span>
      )}
    </div>
  );
}
