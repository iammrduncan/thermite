import type { ReactNode } from "react";
import { cn } from "../lib/utils.ts";
import { type State, type Tone, toneChip, toneChipDot, toneMark } from "./tone.ts";

export type ChipProps =
  | { state: State; className?: string; tone?: never; children?: never }
  | { tone: Tone; children: ReactNode; className?: string; state?: never };

/** A restrained status indicator: natural circular dot and semantic label inside a tight 1 px hairline frame. */
export function Chip(props: ChipProps) {
  const tone = "state" in props && props.state ? props.state.tone : props.tone;
  const label = "state" in props && props.state ? props.state.word : props.children;
  return (
    <span
      className={cn(
        "inline-flex h-6 flex-none items-center gap-1.5 rounded-sm border bg-transparent px-2 text-xs font-semibold whitespace-nowrap",
        toneChip[tone],
        props.className,
      )}
    >
      <span className={cn("size-1.5 flex-none rounded-full", toneChipDot[tone])} />
      {label}
    </span>
  );
}

/** A circular status dot alone, where a word has no room. With a label, it says its state to a screen reader. */
export function Dot({
  tone,
  label,
  className,
}: {
  tone: Tone;
  label?: string;
  className?: string;
}) {
  const looks = cn("inline-block size-2 flex-none rounded-full", toneMark[tone], className);
  return label ? (
    <span role="img" aria-label={label} className={looks} />
  ) : (
    <span aria-hidden="true" className={looks} />
  );
}

/** A quiet tabular count indicator for pending owner actions. */
export function Count({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex h-5 min-w-5 flex-none items-center justify-center rounded-sm border border-needs-edge bg-transparent px-1 font-mono text-xs font-semibold text-needs tabular-nums">
      {children}
    </span>
  );
}

/** A picture's legend: a dot, its word, and an optional count. */
export function Legend({ items }: { items: { tone: Tone; word: string; count?: number }[] }) {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-2 text-xs text-soft">
      {items.map((i) => (
        <li key={i.word} className="inline-flex items-center gap-2">
          <Dot tone={i.tone} />
          {i.word}
          {i.count !== undefined && <span className="text-quiet tabular-nums">{i.count}</span>}
        </li>
      ))}
    </ul>
  );
}
