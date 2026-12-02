import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { Children, type ReactNode, useState } from "react";
import { cn } from "../lib/utils.ts";
import { Dot } from "./chip.tsx";
import type { Tone } from "./tone.ts";

/** Hairline-divided container for collapsible live trace rows. */
export function TraceList({
  children,
  emptyText,
  className,
}: {
  children: ReactNode;
  emptyText?: string;
  className?: string;
}) {
  const count = Children.count(children);
  return (
    <div className={cn("divide-y overflow-hidden rounded-md border bg-background", className)}>
      {count > 0 ? (
        children
      ) : (
        <div className="px-3 py-4 text-center text-xs text-quiet">
          {emptyText ?? "No live trace events yet."}
        </div>
      )}
    </div>
  );
}

/** One collapsible live trace row with chevron, status dot, actor, summary, meta, and monospace body. */
export function TraceItem({
  who,
  title,
  meta,
  tone = "none",
  body,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
  badge,
  className,
}: {
  who: string;
  title: string;
  meta?: string;
  tone?: Tone;
  body?: string;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  badge?: string;
  className?: string;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isOpen = controlledOpen ?? uncontrolledOpen;
  const hasBody = body !== undefined && body.length > 0;

  const toggle = () => {
    const next = !isOpen;
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  const rowContent = (
    <>
      {hasBody ? (
        isOpen ? (
          <ChevronDownIcon className="size-3.5 flex-none text-quiet" aria-hidden="true" />
        ) : (
          <ChevronRightIcon className="size-3.5 flex-none text-quiet" aria-hidden="true" />
        )
      ) : (
        <span className="inline-block size-3.5 flex-none" aria-hidden="true" />
      )}
      <Dot tone={tone} className="size-1.5" />
      <span className="flex-none font-mono text-[11.5px] text-quiet">{who}</span>
      <span className="min-w-0 flex-1 truncate font-medium text-foreground">{title}</span>
      {badge && (
        <span className="flex-none rounded-sm border bg-sidebar px-1.5 py-0.5 font-mono text-[10.5px] text-quiet">
          {badge}
        </span>
      )}
      {meta && (
        <span className="flex-none font-mono text-[11.5px] text-quiet tabular-nums">{meta}</span>
      )}
    </>
  );

  return (
    <div className={cn("bg-background", className)}>
      {hasBody ? (
        <button
          type="button"
          aria-expanded={isOpen}
          onClick={toggle}
          className="flex w-full cursor-pointer items-center gap-2 px-2.5 py-2 text-left text-[13px] outline-none transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {rowContent}
        </button>
      ) : (
        <div className="flex w-full items-center gap-2 px-2.5 py-2 text-left text-[13px]">
          {rowContent}
        </div>
      )}
      {hasBody && isOpen && (
        <div className="border-t bg-sidebar/40 p-2">
          <pre className="rounded-sm border bg-sidebar p-2.5 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-soft">
            {body}
          </pre>
        </div>
      )}
    </div>
  );
}
