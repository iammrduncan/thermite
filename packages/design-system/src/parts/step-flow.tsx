import { CheckIcon, XIcon } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { cn } from "../lib/utils.ts";

/** Execution state for a single stage in `StepFlow`. */
export type StepFlowStatus = "pending" | "active" | "done" | "failed";

/** Single stage descriptor for `StepFlow`. */
export interface StepFlowItem {
  /** Stable unique identifier (used as React key and optional `data-step-id`). */
  id: string;
  /** Short imperative stage label (e.g. "Stage & verify artifacts"). */
  label: string;
  /** Current stage status. */
  status: StepFlowStatus;
  /** Optional compact monospace subtitle (e.g. "42% · 20.4 MB/s", "Verified", "Queued"). */
  detail?: ReactNode;
  /** Optional right-aligned tabular timing or compact readout (e.g. "01:42", "02:18", "ERR"). */
  meta?: ReactNode;
  /**
   * Optional 0–100 determinate progress for the active outgoing rail.
   * When omitted on an active stage, the rail renders an indeterminate scanning pulse.
   */
  progressPct?: number;
  /** Optional `data-testid` applied to this step item. */
  testId?: string;
}

export interface StepFlowProps {
  /** Ordered pipeline or wizard stages. */
  steps: readonly StepFlowItem[];
  /** Optional trailing status element aligned to the top-right (e.g. a LIVE indicator). */
  trailing?: ReactNode;
  /** Accessible label for the `<ol>` stage list (default `"Progress steps"`). */
  label?: string;
  /** Compact density for tight headers and setup wizards (22 px nodes, no subtitle padding). */
  compact?: boolean;
  /** Optional `data-testid` on the root wrapper. */
  "data-testid"?: string;
  className?: string;
}

function clampPct(pct: number): number {
  if (!Number.isFinite(pct)) return 0;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

function formatStepIndex(idx: number, total: number): string {
  const n = idx + 1;
  return total >= 10 || n < 10 ? String(n).padStart(2, "0") : String(n);
}

/**
 * Magnesium Instrument Track (`StepFlow`): tight 5 px squircle step nodes connected by a 3 px
 * directional rail with tabular timing readouts, an animated SVG perimeter trace on the active
 * node, determinate or indeterminate rail progress, and container-responsive vertical stacking
 * below 520 px.
 */
export function StepFlow({
  steps,
  trailing,
  label = "Progress steps",
  compact = false,
  "data-testid": dataTestId,
  className,
}: StepFlowProps) {
  if (steps.length === 0) return null;

  const listStyle = {
    "--mg-step-count": String(steps.length),
  } as CSSProperties;

  return (
    <div
      data-testid={dataTestId}
      data-compact={compact ? "true" : undefined}
      className={cn("@container flex w-full flex-col gap-2.5", className)}
    >
      {trailing && <div className="flex items-center justify-end gap-2">{trailing}</div>}
      <ol aria-label={label} style={listStyle} className="mg-step-flow m-0 list-none p-0">
        {steps.map((step, idx) => {
          const isLast = idx === steps.length - 1;
          const isActive = step.status === "active";
          const isDone = step.status === "done";
          const isFailed = step.status === "failed";
          const hasDeterminate = isActive && typeof step.progressPct === "number";
          const pct = hasDeterminate ? clampPct(step.progressPct as number) : 0;

          const nodeClasses = cn(
            "relative z-10 grid shrink-0 place-items-center rounded-[5px] border font-mono font-semibold tabular-nums transition-colors duration-150",
            compact ? "size-[22px] text-[10.5px]" : "size-[26px] text-[11px]",
            isDone && "border-good-edge bg-good-tint text-good",
            isActive && "border-transparent bg-brand-accent-tint text-brand-accent",
            isFailed && "border-wrong-edge bg-wrong-tint text-wrong",
            step.status === "pending" && "border-border bg-sidebar text-quiet",
          );

          const labelClasses = cn(
            "truncate leading-snug transition-colors duration-150",
            compact ? "text-xs" : "text-[12.5px]",
            isActive && "font-semibold text-foreground",
            isDone && "font-medium text-soft",
            isFailed && "font-semibold text-wrong",
            step.status === "pending" && "font-medium text-quiet",
          );

          const detailClasses = cn(
            "truncate font-mono text-[11px] leading-tight tabular-nums",
            isDone && "text-good",
            isActive && "text-working",
            isFailed && "text-wrong",
            step.status === "pending" && "text-quiet",
          );

          const metaClasses = cn(
            "shrink-0 font-mono text-[10.5px] tabular-nums",
            isActive && "font-semibold text-foreground",
            isFailed && "font-semibold text-wrong",
            (isDone || step.status === "pending") && "text-quiet",
          );

          return (
            <li
              key={step.id}
              data-testid={step.testId}
              data-step-id={step.id}
              data-step-state={step.status}
              aria-current={isActive ? "step" : undefined}
              className="mg-step-item"
            >
              <div className="mg-step-rail-row">
                <div className={nodeClasses}>
                  {isActive && (
                    <svg
                      className="mg-step-trace"
                      viewBox="0 0 28 28"
                      fill="none"
                      aria-hidden="true"
                    >
                      <rect
                        className="mg-step-trace-bg"
                        x="1"
                        y="1"
                        width="26"
                        height="26"
                        rx="5"
                      />
                      <rect
                        className="mg-step-trace-fg"
                        x="1"
                        y="1"
                        width="26"
                        height="26"
                        rx="5"
                      />
                    </svg>
                  )}
                  {isDone ? (
                    <span className="mg-step-pop inline-flex">
                      <CheckIcon className={compact ? "size-3" : "size-3.5"} aria-hidden="true" />
                    </span>
                  ) : isFailed ? (
                    <span className="mg-step-pop inline-flex">
                      <XIcon className={compact ? "size-3" : "size-3.5"} aria-hidden="true" />
                    </span>
                  ) : (
                    <span>{formatStepIndex(idx, steps.length)}</span>
                  )}
                </div>

                {!isLast && (
                  <div className="mg-step-conn" aria-hidden="true">
                    <div
                      className={cn(
                        "mg-step-conn-bar",
                        isDone && "mg-step-bar-done",
                        isActive && hasDeterminate && "mg-step-bar-det",
                        isActive && !hasDeterminate && "mg-step-bar-indet",
                        isFailed && "mg-step-bar-fail",
                      )}
                      style={
                        hasDeterminate
                          ? ({ "--mg-step-pct": `${pct}%` } as CSSProperties)
                          : undefined
                      }
                    />
                  </div>
                )}
              </div>

              <div className={cn("flex min-w-0 flex-1 flex-col", compact ? "gap-0.5" : "gap-0.5")}>
                <div className="flex items-baseline justify-between gap-2">
                  <span className={labelClasses} title={step.label}>
                    {step.label}
                  </span>
                  {step.meta !== undefined && step.meta !== null && step.meta !== "" && (
                    <span className={metaClasses}>{step.meta}</span>
                  )}
                </div>
                {step.detail !== undefined && step.detail !== null && step.detail !== "" && (
                  <span className={detailClasses}>{step.detail}</span>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
