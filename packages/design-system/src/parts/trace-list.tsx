import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { Children, memo, type ReactNode, useState } from "react";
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

export interface TraceItemProps {
  who: string;
  title: string;
  meta?: string;
  tone?: Tone;
  body?: string;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  badge?: string;
  /** Optional interactive action (e.g. Diff) rendered beside `meta`, outside the expand button. */
  action?: ReactNode;
  /** Stable ID emitted as `data-message-id` on the root element for MessageScroller pinning. */
  messageId?: string;
  "data-message-id"?: string;
  "data-testid"?: string;
  className?: string;
}

/** One collapsible live trace row with chevron, status dot, actor, summary, optional action, meta, and monospace body. */
export const TraceItem = memo(function TraceItem({
  who,
  title,
  meta,
  tone = "none",
  body,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
  badge,
  action,
  messageId,
  "data-message-id": dataMessageId,
  "data-testid": dataTestId,
  className,
}: TraceItemProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isOpen = controlledOpen ?? uncontrolledOpen;
  const hasBody = body !== undefined && body.length > 0;

  const toggle = () => {
    const next = !isOpen;
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  const metaNode = meta ? (
    <span className="flex-none font-mono text-[11.5px] text-quiet tabular-nums">{meta}</span>
  ) : null;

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
      <span title={title} className="min-w-0 flex-1 truncate font-medium text-foreground">
        {title}
      </span>
      {badge && (
        <span className="flex-none rounded-sm border bg-sidebar px-1.5 py-0.5 font-mono text-[10.5px] text-quiet">
          {badge}
        </span>
      )}
      {!action && metaNode}
    </>
  );

  const rowClass = cn(
    "flex min-w-0 flex-1 items-center gap-2 py-2 pl-2.5 text-left",
    action ? "pr-1.5" : "pr-2.5",
  );

  return (
    <div
      data-slot="trace-item"
      data-message-id={dataMessageId ?? messageId}
      data-testid={dataTestId}
      className={cn("bg-background", className)}
    >
      <div
        className={cn(
          "flex w-full items-center text-[13px]",
          hasBody && "transition-colors hover:bg-muted/60",
        )}
      >
        {hasBody ? (
          <button
            type="button"
            aria-expanded={isOpen}
            onClick={toggle}
            className={cn(
              rowClass,
              "cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            )}
          >
            {rowContent}
          </button>
        ) : (
          <div className={rowClass}>{rowContent}</div>
        )}
        {action && (
          <div className="flex flex-none items-center gap-2 py-1 pr-2.5 pl-0.5">
            {action}
            {metaNode}
          </div>
        )}
      </div>
      {hasBody && isOpen && (
        <div className="border-t bg-sidebar/40 p-2">
          <pre className="rounded-sm border bg-sidebar p-2.5 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-soft">
            {body}
          </pre>
        </div>
      )}
    </div>
  );
});
