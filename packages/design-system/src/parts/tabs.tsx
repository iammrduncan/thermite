import type { MouseEvent, ReactNode } from "react";
import { cn } from "../lib/utils.ts";

/** One tab: a part of one view, either linking to a URL or selected in place. */
export interface Tab {
  id: string;
  label: string;
  count?: ReactNode;
  href?: string;
  title?: string;
}

/** Underline tabs highlighted with the brand accent. */
export function Tabs({
  label,
  tabs,
  chosen,
  onChoose,
  bare = false,
  className,
}: {
  label: string;
  tabs: readonly Tab[];
  chosen: string;
  onChoose?: (id: string, event: MouseEvent<HTMLElement>) => void;
  /** Omit the bottom border when embedded inside a hairline bar such as `WorkbenchSubbar`. */
  bare?: boolean;
  className?: string;
}) {
  return (
    <div
      role="tablist"
      aria-label={label}
      className={cn("flex flex-wrap items-center gap-x-5", !bare && "border-b", className)}
    >
      {tabs.map((t) => {
        const picked = t.id === chosen;
        const looks = cn(
          "-mb-px inline-flex h-(--control-h) items-center gap-1.5 border-b-2 text-[13px] whitespace-nowrap outline-none transition-colors focus-visible:text-brand-accent",
          picked
            ? "border-brand-accent font-semibold text-foreground"
            : "border-transparent font-medium text-quiet hover:text-foreground",
        );
        const content = (
          <>
            <span>{t.label}</span>
            {t.count !== undefined && (
              <span
                className={cn(
                  "font-mono text-[11.5px] font-normal tabular-nums",
                  picked ? "text-soft" : "text-quiet",
                )}
              >
                {t.count}
              </span>
            )}
          </>
        );
        return t.href !== undefined ? (
          <a
            key={t.id}
            role="tab"
            aria-selected={picked}
            href={t.href}
            title={t.title}
            onClick={(e) => onChoose?.(t.id, e)}
            className={looks}
          >
            {content}
          </a>
        ) : (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={picked}
            title={t.title}
            onClick={(e) => onChoose?.(t.id, e)}
            className={looks}
          >
            {content}
          </button>
        );
      })}
    </div>
  );
}
