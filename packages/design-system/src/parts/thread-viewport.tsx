import type { ReactNode } from "react";
import { cn } from "../lib/utils.ts";

export interface ThreadViewportProps {
  /** Fixed top slot (e.g. filter bar, lane tabs, or status banners). */
  header?: ReactNode;
  /** Viewport-locked scrollable body slot (`min-h-0 flex-1 overflow-hidden`). */
  children: ReactNode;
  /** Fixed bottom slot (e.g. bottom-docked SteeringComposer). */
  footer?: ReactNode;
  /** Accessible region label; renders a `<section>` landmark when provided. */
  label?: string;
  className?: string;
  bodyClassName?: string;
  footerClassName?: string;
}

/** Pure-layout viewport-locked flex column with fixed header/footer slots (zero optional peers). */
export function ThreadViewport({
  header,
  children,
  footer,
  label,
  className,
  bodyClassName,
  footerClassName,
}: ThreadViewportProps) {
  const Tag = label ? "section" : "div";
  return (
    <Tag
      aria-label={label}
      data-slot="thread-viewport"
      className={cn("flex min-h-0 flex-1 flex-col overflow-hidden bg-background", className)}
    >
      {header != null && (
        <div data-slot="thread-viewport-header" className="shrink-0">
          {header}
        </div>
      )}
      <div
        data-slot="thread-viewport-body"
        className={cn("relative flex min-h-0 flex-1 flex-col overflow-hidden", bodyClassName)}
      >
        {children}
      </div>
      {footer != null && (
        <div
          data-slot="thread-viewport-footer"
          className={cn("shrink-0 pb-[max(0.5rem,env(safe-area-inset-bottom))]", footerClassName)}
        >
          {footer}
        </div>
      )}
    </Tag>
  );
}
