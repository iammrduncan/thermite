import type { MouseEvent, ReactNode } from "react";
import { cn } from "../lib/utils.ts";
import { type Tone, toneBar } from "./tone.ts";

/** Flat hairline-divided list with top and bottom rules and zero outer bubble card chrome. */
export function HairlineList({
  children,
  label,
  className,
}: {
  children: ReactNode;
  label?: string;
  className?: string;
}) {
  const looks = cn("divide-y border-y bg-background", className);
  if (label) {
    return (
      <section aria-label={label} data-mg-surface="list" className={looks}>
        {children}
      </section>
    );
  }
  return (
    <div data-mg-surface="list" className={looks}>
      {children}
    </div>
  );
}

/** Clickable or static row inside a `HairlineList`. */
export function HairlineRow({
  children,
  onClick,
  onContextMenu,
  href,
  selected = false,
  title,
  className,
}: {
  children: ReactNode;
  onClick?: (event: MouseEvent<HTMLElement>) => void;
  onContextMenu?: (event: MouseEvent<HTMLElement>) => void;
  href?: string;
  /** Highlights the row with a muted surface and a 2 px brand-accent left rule. */
  selected?: boolean;
  title?: string;
  className?: string;
}) {
  const looks = cn(
    "flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/60",
    selected && "bg-muted/60 shadow-[inset_2px_0_0_var(--brand-accent)]",
    (href !== undefined || onClick !== undefined) &&
      "cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    className,
  );

  if (href !== undefined) {
    return (
      <a
        href={href}
        onClick={onClick}
        onContextMenu={onContextMenu}
        title={title}
        className={looks}
      >
        {children}
      </a>
    );
  }
  if (onClick !== undefined) {
    return (
      <button
        type="button"
        onClick={onClick}
        onContextMenu={onContextMenu}
        title={title}
        className={looks}
      >
        {children}
      </button>
    );
  }
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: forwards context-menu events when wrapped in ContextMenuTrigger asChild
    <div onContextMenu={onContextMenu} title={title} className={looks}>
      {children}
    </div>
  );
}

/**
 * Crisp 6 px (`h-1.5`) horizontal utilization track with semantic fill and right-aligned tabular
 * readout (defaults to `${pct}%` when `label` is omitted).
 */
export function UtilBar({
  pct,
  label,
  tone = "working",
  widthClass = "w-[68px]",
  className,
}: {
  pct: number;
  /** Optional custom readout replacing `${pct}%` (e.g. a facet count or capacity string). */
  label?: string;
  tone?: Tone;
  widthClass?: string;
  className?: string;
}) {
  const clamped = Math.max(0, Math.min(100, Math.round(Number.isFinite(pct) ? pct : 0)));
  const readout = label ?? `${clamped}%`;
  const accessible = label ? `${label} (${clamped}%)` : `${clamped}%`;
  return (
    <span className={cn("inline-flex items-center gap-2", className)}>
      <svg
        role="img"
        aria-label={accessible}
        viewBox="0 0 100 6"
        preserveAspectRatio="none"
        className={cn("block h-1.5 flex-none overflow-hidden rounded-[2px] bg-muted", widthClass)}
      >
        {clamped > 0 && <rect x={0} y={0} width={clamped} height={6} className={toneBar[tone]} />}
      </svg>
      <span className="min-w-8 flex-none text-right font-mono text-xs text-soft tabular-nums">
        {readout}
      </span>
    </span>
  );
}
