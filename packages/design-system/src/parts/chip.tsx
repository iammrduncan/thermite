import type { ReactNode } from "react";
import { cn } from "../lib/utils.ts";
import { type State, type Tone, toneChip, toneChipDot, toneMark, toneText } from "./tone.ts";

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

/** Semantic tone for typographic inline `Status`, including the preset brand accent. */
export type StatusTone = Tone | "brand";

const STATUS_TEXT: Record<StatusTone, string> = {
  ...toneText,
  brand: "text-brand-accent",
};

const STATUS_DOT: Record<StatusTone, string> = {
  ...toneMark,
  brand: "bg-brand-accent",
};

export type StatusProps =
  | { state: State; className?: string; tone?: never; children?: never }
  | { tone: StatusTone; children: ReactNode; className?: string; state?: never };

/**
 * Typographic inline status: a circular 6 px dot paired with semantic ink on a transparent
 * background (zero pill border or pastel wash).
 */
export function Status(props: StatusProps) {
  const tone: StatusTone = "state" in props && props.state ? props.state.tone : props.tone;
  const label = "state" in props && props.state ? props.state.word : props.children;
  return (
    <span
      className={cn(
        "inline-flex flex-none items-center gap-1.5 bg-transparent p-0 text-[12.5px] font-medium whitespace-nowrap",
        STATUS_TEXT[tone],
        props.className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn("size-1.5 flex-none rounded-full", STATUS_DOT[tone])}
      />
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

/** A crisp monospace tabular count indicator without a pill border. */
export function Count({
  children,
  tone = "needs",
  className,
}: {
  children: ReactNode;
  tone?: Tone;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex flex-none items-center font-mono text-xs font-semibold tabular-nums",
        toneText[tone],
        className,
      )}
    >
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
