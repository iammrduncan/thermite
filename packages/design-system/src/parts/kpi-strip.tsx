import type { ReactNode } from "react";
import { cn } from "../lib/utils.ts";
import { type Tone, toneText } from "./tone.ts";

const STRIP_COLUMNS = {
  4: [
    "grid-cols-2 @[640px]:grid-cols-4",
    "[&>*:nth-child(even)]:border-l [&>*:nth-child(n+3)]:border-t",
    "@[640px]:[&>*:nth-child(n+2)]:border-l @[640px]:[&>*:nth-child(n+3)]:border-t-0",
  ],
  5: [
    "grid-cols-2 @[540px]:grid-cols-3 @[860px]:grid-cols-5",
    "@max-[540px]:[&>*:nth-child(even)]:border-l @max-[540px]:[&>*:nth-child(n+3)]:border-t",
    "@[540px]:@max-[860px]:[&>*:not(:nth-child(3n+1))]:border-l @[540px]:@max-[860px]:[&>*:nth-child(n+4)]:border-t",
    "@[860px]:[&>*:nth-child(n+2)]:border-l",
  ],
} as const;

export interface KpiStripProps {
  children: ReactNode;
  label?: string;
  columns?: 4 | 5;
  className?: string;
}

/**
 * Flat 0 px hairline KPI strip: 2-col on compact viewports, 4×1 on desktop by default, or
 * 3-col tablet / 5×1 desktop when `columns={5}`, divided strictly by 1 px hairlines with zero
 * card chrome.
 */
export function KpiStrip({
  children,
  label = "Summary metrics",
  columns = 4,
  className,
}: KpiStripProps) {
  return (
    <section
      aria-label={label}
      data-mg-surface="kpi"
      className={cn("@container flex-none border-b bg-background", className)}
    >
      <div className={cn("grid", STRIP_COLUMNS[columns])}>{children}</div>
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
