import type { ReactNode } from "react";
import { cn } from "../lib/utils.ts";
import { Dot } from "./chip.tsx";

export interface NeedCardProps {
  who: ReactNode;
  question: ReactNode;
  note?: ReactNode;
  /** Optional bottom slot (e.g. a decision note `TextInput` on `bg-background`). */
  footer?: ReactNode;
  className?: string;
  "data-testid"?: string;
  /** The choices: plain ones first, the main one last. */
  children?: ReactNode;
}

/**
 * Something that waits for the owner, rendered as a uniform 1 px amber hairline panel with a
 * circular status dot and zero coloured left stripe (semantic sibling of `Wrong`): who asks,
 * the question, an optional quiet note, optional footer slot, and its actions with the main one last.
 */
export function NeedCard({
  who,
  question,
  note,
  footer,
  className,
  "data-testid": dataTestId,
  children,
}: NeedCardProps) {
  return (
    <article
      data-slot="need-card"
      data-testid={dataTestId}
      className={cn(
        "flex min-w-0 max-w-full flex-col gap-2.5 rounded-md border border-needs-edge bg-needs-card p-3.5 sm:p-4",
        className,
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-x-3.5 gap-y-2.5">
        <div className="flex min-w-0 flex-[1_1_260px] flex-col gap-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <Dot tone="needs" className="size-1.5" />
            <span className="min-w-0 break-words font-mono text-xs text-needs">{who}</span>
          </div>
          <div className="break-words text-sm font-semibold text-foreground">{question}</div>
          {note && <div className="break-words text-xs text-soft">{note}</div>}
        </div>
        {children && (
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">{children}</div>
        )}
      </div>
      {footer && <div className="min-w-0 pt-0.5">{footer}</div>}
    </article>
  );
}
