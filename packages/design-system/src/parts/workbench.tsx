import { Children, type MouseEvent, type ReactNode } from "react";
import { cn } from "../lib/utils.ts";

/** One breadcrumb segment in a `WorkbenchBar`. */
export interface WorkbenchCrumb {
  label: string;
  href?: string;
  onClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
  title?: string;
}

/** Full-viewport flex column container for dense operational workbenches (runs, explorer). */
export function Workbench({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      data-mg-surface="canvas"
      className={cn("flex min-h-0 flex-1 flex-col overflow-hidden bg-background", className)}
    >
      {children}
    </div>
  );
}

/** Sharp 52 px workbench topbar with left identity (`crumbs`, `title`, `meta`, `state`) and right `actions`. */
export function WorkbenchBar({
  crumbs,
  title,
  meta,
  state,
  actions,
  children,
  className,
}: {
  crumbs?: readonly WorkbenchCrumb[];
  title: ReactNode;
  meta?: ReactNode;
  state?: ReactNode;
  actions?: ReactNode;
  /** Optional full-width strip below the primary header line (e.g. live broadcast banner). */
  children?: ReactNode;
  className?: string;
}) {
  const hasChildren = Children.toArray(children).length > 0;
  return (
    <header
      data-mg-surface="bar"
      className={cn(
        "flex min-h-[52px] flex-none flex-col justify-center gap-2 border-b bg-background px-4 py-2 md:px-5",
        className,
      )}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 xl:flex-nowrap xl:gap-3">
        <div className="flex min-w-0 basis-[200px] grow flex-wrap items-center gap-2 overflow-hidden xl:flex-nowrap">
          {crumbs && crumbs.length > 0 && (
            <nav
              aria-label="Breadcrumb"
              className="flex shrink-0 items-center gap-1.5 text-[13px] text-quiet"
            >
              {crumbs.map((c) => (
                <span key={`${c.href ?? ""}-${c.label}`} className="contents">
                  {c.href !== undefined ? (
                    <a
                      href={c.href}
                      title={c.title}
                      onClick={c.onClick}
                      className="rounded-sm outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {c.label}
                    </a>
                  ) : (
                    <span title={c.title}>{c.label}</span>
                  )}
                  <span aria-hidden="true">/</span>
                </span>
              ))}
            </nav>
          )}
          <h1 className="min-w-0 truncate text-[15.5px] font-semibold tracking-tight text-foreground">
            {title}
          </h1>
          {meta !== undefined && meta !== null && (
            <span className="flex max-w-full flex-none items-center gap-1.5 font-mono text-xs text-quiet">
              {meta}
            </span>
          )}
          {state}
        </div>
        {actions !== undefined && actions !== null && (
          <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">{actions}</div>
        )}
      </div>
      {hasChildren && <div className="flex w-full flex-col gap-2">{children}</div>}
    </header>
  );
}

/**
 * Sharp 42 px workbench sub-bar holding underline `Tabs` flush on the bottom hairline on the left
 * and view/layout controls on the right.
 */
export function WorkbenchSubbar({
  tabs,
  children,
  end,
  actions,
  wrap = false,
  className,
}: {
  /** Underline `Tabs` placed on the left, rendered with `border-b-0` so it sits flush on the subbar hairline. */
  tabs?: ReactNode;
  /** Alternative left-side content when `tabs` is not passed. */
  children?: ReactNode;
  /** Right-aligned controls (e.g. layout segmented toggle). */
  end?: ReactNode;
  /** Alias for `end` for parity with `WorkbenchBar`. */
  actions?: ReactNode;
  /** Allow the subbar items and trailing controls to wrap onto a second line on narrow panes. */
  wrap?: boolean;
  className?: string;
}) {
  const right = end ?? actions;
  return (
    <div
      data-mg-surface="bar"
      className={cn(
        "flex min-h-[42px] flex-none items-center justify-between gap-x-3 gap-y-1.5 border-b bg-background px-4 md:px-5",
        wrap
          ? "flex-wrap py-1"
          : "no-scrollbar h-[42px] flex-nowrap overflow-x-auto overflow-y-hidden",
        className,
      )}
    >
      <div
        className={cn(
          "flex min-w-0 max-w-full items-stretch self-stretch [&_[role=tab]]:h-auto [&_[role=tab]]:min-h-[41px] [&_[role=tab]]:shrink-0 [&_[role=tablist]]:flex-nowrap [&_[role=tablist]]:border-b-0",
          wrap ? "flex-wrap items-center gap-2" : "no-scrollbar overflow-x-auto overflow-y-hidden",
        )}
      >
        {tabs}
        {children}
      </div>
      {right !== undefined && right !== null && (
        <div
          className={cn(
            "flex shrink-0 items-center gap-2 py-1.5",
            wrap ? "max-w-full flex-wrap" : "flex-nowrap",
          )}
        >
          {right}
        </div>
      )}
    </div>
  );
}
